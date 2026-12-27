// Per-SM throughput of mma.sync m16n8k16 (bf16 in, f32 accumulate): 1 CTA of W warps, 8 independent accumulators per warp.
#include <cuda_runtime.h>
#include <cstdint>
template <int W>
__global__ void __launch_bounds__(W * 32, 1) mm(float* o, long long* cyc, int n) {
  uint32_t a[4], b[2];
  for (int j = 0; j < 4; j++) a[j] = 0x3f803f80u + threadIdx.x + j;
  for (int j = 0; j < 2; j++) b[j] = 0x3f803f80u + threadIdx.x * 3 + j;
  float d[8][4] = {};
  __syncthreads();
  const long long c0 = clock64();
  for (int i = 0; i < n; i++) {
#pragma unroll
    for (int k = 0; k < 8; k++)
      asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.bf16.bf16.f32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
                   : "+f"(d[k][0]), "+f"(d[k][1]), "+f"(d[k][2]), "+f"(d[k][3]) : "r"(a[0]), "r"(a[1]), "r"(a[2]), "r"(a[3]), "r"(b[0]), "r"(b[1]));
  }
  __syncthreads();
  const long long c1 = clock64();
  float s = 0;
  for (int k = 0; k < 8; k++) s += d[k][0] + d[k][1] + d[k][2] + d[k][3];
  if (s == 1.2345f) o[0] = s;
  if (threadIdx.x == 0) cyc[W] = c1 - c0;
}
extern "C" void mma_run(float* o, long long* cyc, int n) {
  mm<4><<<1, 128>>>(o, cyc, n); mm<8><<<1, 256>>>(o, cyc, n); mm<16><<<1, 512>>>(o, cyc, n);
  mm<8><<<148, 256>>>(o, cyc + 32, n);
}
