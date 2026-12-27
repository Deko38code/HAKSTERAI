// Reduction throughput: every CTA's 128 threads add a 128-row x 16-token tile of partial sums to global memory, `segs` times (other
// tiles each time), then one thread waits until its last word shows the sum (v: 0 scalar u64 [t][M], 1 f32 v4 [M][16], 2 scalar f32 [t][M]).
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;
DI u64 now() { u64 t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory"); return t; }
__global__ void __launch_bounds__(128, 1) redb(void* y, int M, int segs, int v, u64* out) {
  const int c = blockIdx.x, r = threadIdx.x;
  __syncthreads();
  const u64 t0 = now();
  for (int s = 0; s < segs; s++) {
    const int tile = (c * segs + s) % (M / 128), row = tile * 128 + r;
    if (v == 0) {
      u64* p = (u64*)y + row;
      for (int t = 0; t < 16; t++) asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p + (size_t)t * M), "l"(257ull) : "memory");
    } else if (v == 1) {
      float* p = (float*)y + (size_t)row * 16;
      for (int t = 0; t < 16; t += 4) asm volatile("red.relaxed.gpu.global.add.v4.f32 [%0], {%1, %2, %3, %4};" ::"l"(p + t), "f"(1.0f), "f"(1.0f), "f"(1.0f), "f"(1.0f) : "memory");
    } else {
      float* p = (float*)y + row;
      for (int t = 0; t < 16; t++) asm volatile("red.relaxed.gpu.global.add.f32 [%0], %1;" ::"l"(p + (size_t)t * M), "f"(1.0f) : "memory");
    }
  }
  const u64 t1 = now();
  __syncthreads();
  if (r == 0) {
    asm volatile("fence.acq_rel.gpu;" ::: "memory");
    const u64 t2 = now();
    out[c * 4 + 0] = t1 - t0, out[c * 4 + 1] = t2 - t0;
  }
}
extern "C" int redb_run(void* y, int M, int segs, int v, int nc, u64* out) {
  redb<<<nc, 128>>>(y, M, segs, v, out);
  return (int)cudaDeviceSynchronize();
}
