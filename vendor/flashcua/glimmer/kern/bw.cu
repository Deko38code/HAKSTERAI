// How fast can 148 SMs stream B bytes once (no L2 reuse)? Each warp: D independent 16-byte loads per lane in flight.
#include <cuda_runtime.h>
#include <cstdint>
#include <cstdio>
template <int D>
__global__ void __launch_bounds__(512, 1) rd(const uint4* p, size_t n, uint32_t* out) {
  const size_t W = (size_t)gridDim.x * blockDim.x / 32, w = ((size_t)blockIdx.x * blockDim.x + threadIdx.x) / 32, lane = threadIdx.x & 31;
  const size_t per = n / 32 / W, b = w * per;  // units of 512 bytes
  uint32_t x = 0;
  for (size_t i = 0; i < per; i += D) {
    uint4 v[D];
#pragma unroll
    for (int d = 0; d < D; ++d) if (i + d < per) asm volatile("ld.global.nc.L1::no_allocate.v4.u32 {%0,%1,%2,%3}, [%4];" : "=r"(v[d].x), "=r"(v[d].y), "=r"(v[d].z), "=r"(v[d].w) : "l"(p + (b + i + d) * 32 + lane));
#pragma unroll
    for (int d = 0; d < D; ++d) if (i + d < per) x ^= v[d].x ^ v[d].w;
  }
  if (x == 0x12345) out[0] = x;
}
extern "C" void bench() {
  int sms; cudaDeviceGetAttribute(&sms, cudaDevAttrMultiProcessorCount, 0);
  const size_t TOT = 2048ull << 20; uint4* p; cudaMalloc(&p, TOT); cudaMemset(p, 1, TOT); uint32_t* o; cudaMalloc(&o, 64);
  cudaEvent_t a, b; cudaEventCreate(&a); cudaEventCreate(&b);
  for (size_t mb : {4, 16, 32, 64, 150, 512}) {
    for (int th : {256, 512}) {
      const size_t n = (mb << 20) / 16; const int reps = (int)(TOT / (mb << 20));
      for (int pass = 0; pass < 2; ++pass) {
        cudaEventRecord(a);
        for (int r = 0; r < reps; ++r) rd<8><<<sms, th>>>(p + n * r, n, o);
        cudaEventRecord(b); cudaEventSynchronize(b);
        float ms; cudaEventElapsedTime(&ms, a, b);
        if (pass) printf("%4zu MB  %3d thr/SM  %8.2f us/launch  %5.2f TB/s\n", mb, th, ms * 1e3 / reps, (double)(mb << 20) * reps / ms / 1e9);
      }
    }
  }
}
