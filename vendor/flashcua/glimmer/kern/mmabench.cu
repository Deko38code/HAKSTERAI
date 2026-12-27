// Throughput of mma.sync m16n8k16 f16->f32 on this GPU: every warp issues independent chains.
#include <cuda_runtime.h>
#include <cstdint>
#include <cstdio>
template <int C>
__global__ void k(float* out, int iters) {
  float c[C][4] = {};
  uint32_t a0 = threadIdx.x, a1 = a0 * 3, a2 = a0 * 5, a3 = a0 * 7, b0 = a0 ^ 9, b1 = a0 ^ 11;
  for (int i = 0; i < iters; ++i)
#pragma unroll
    for (int j = 0; j < C; ++j)
      asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
                   : "+f"(c[j][0]), "+f"(c[j][1]), "+f"(c[j][2]), "+f"(c[j][3]) : "r"(a0), "r"(a1), "r"(a2), "r"(a3), "r"(b0), "r"(b1));
  float s = 0;
#pragma unroll
  for (int j = 0; j < C; ++j) s += c[j][0] + c[j][1] + c[j][2] + c[j][3];
  out[blockIdx.x * blockDim.x + threadIdx.x] = s;
}
extern "C" void bench() {
  int sms; cudaDeviceGetAttribute(&sms, cudaDevAttrMultiProcessorCount, 0);
  float* o; cudaMalloc(&o, 1 << 24);
  cudaEvent_t a, b; cudaEventCreate(&a); cudaEventCreate(&b);
  for (int warps : {4, 8, 16, 32}) {
    const int it = 4096;
    k<8><<<sms, warps * 32>>>(o, it); cudaEventRecord(a); k<8><<<sms, warps * 32>>>(o, it); cudaEventRecord(b); cudaEventSynchronize(b);
    float ms; cudaEventElapsedTime(&ms, a, b);
    double mmas = (double)sms * warps * it * 8, fl = mmas * 4096 * 2;
    int clk; cudaDeviceGetAttribute(&clk, cudaDevAttrClockRate, 0);
    printf("warps/SM %2d: %.1f TFLOPS (f16 mma.sync)  = %.2f cycles per mma per SM at %.2f GHz\n", warps, fl / ms / 1e9, (ms * 1e-3 * clk * 1e3) / (mmas / sms), clk / 1e6);
  }
}
