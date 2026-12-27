// Per-SM throughput of single instruction kinds: 1 CTA of 512 threads, 8 independent chains per thread.
#include <cuda_runtime.h>
#include <cuda_fp16.h>
#include <cuda_bf16.h>
#include <cstdint>
#define DI __device__ __forceinline__
template <int K>
DI void op(float (&a)[8], uint32_t (&u)[8]) {
#pragma unroll
  for (int j = 0; j < 8; j++) {
    if (K == 0) a[j] = a[j] + 1.0001f;  // FADD
    if (K == 1) u[j] = (u[j] ^ 0x1234u) & 0xFFFF0FFFu | (u[j] >> 3);  // LOP3-ish
    if (K == 2) { uint32_t r; asm volatile("{\n .reg .b8 q;\n cvt.rn.satfinite.e2m1x2.f32 q, %1, %2;\n cvt.u32.u8 %0, q;\n}" : "=r"(r) : "f"(a[j]), "f"(a[(j + 1) & 7])); u[j] += r; }
    if (K == 3) { uint32_t h; asm volatile("{\n .reg .b8 b;\n cvt.u8.u32 b, %1;\n cvt.rn.f16x2.e2m1x2 %0, b;\n}" : "=r"(h) : "r"(u[j])); u[j] = h; }
    if (K == 4) { float f; asm volatile("{\n .reg .b16 hh;\n mov.b32 {hh, _}, %1;\n cvt.f32.f16 %0, hh;\n}" : "=f"(f) : "r"(u[j])); a[j] += f; }
    if (K == 5) { a[j] = __bfloat162float(__float2bfloat16(a[j] * 1.0001f)); }
    if (K == 6) { const __nv_bfloat162 h = __floats2bfloat162_rn(a[j], a[(j + 1) & 7]); u[j] += *reinterpret_cast<const uint32_t*>(&h); }
    if (K == 7) { a[j] = __frcp_rn(a[j]); }
    if (K == 8) { a[j] = fmaxf(a[j], fabsf(a[(j + 3) & 7])); }
    if (K == 9) { float f; asm volatile("cvt.rn.f32.s32 %0, %1;" : "=f"(f) : "r"(u[j])); a[j] += f; }
  }
}
template <int K>
__global__ void __launch_bounds__(512, 1) th(float* o, long long* cyc, int n) {
  float a[8]; uint32_t u[8];
  for (int j = 0; j < 8; j++) a[j] = threadIdx.x * 0.001f + j, u[j] = threadIdx.x * 77 + j;
  __syncthreads();
  const long long c0 = clock64();
  for (int i = 0; i < n; i++) op<K>(a, u);
  __syncthreads();
  const long long c1 = clock64();
  float s = 0; for (int j = 0; j < 8; j++) s += a[j] + (float)u[j];
  if (s == 1.2345f) o[0] = s;
  if (threadIdx.x == 0) cyc[K] = c1 - c0;
}
extern "C" void ith_run(float* o, long long* cyc, int n) {
  th<0><<<1, 512>>>(o, cyc, n); th<1><<<1, 512>>>(o, cyc, n); th<2><<<1, 512>>>(o, cyc, n); th<3><<<1, 512>>>(o, cyc, n); th<4><<<1, 512>>>(o, cyc, n);
  th<5><<<1, 512>>>(o, cyc, n); th<6><<<1, 512>>>(o, cyc, n); th<7><<<1, 512>>>(o, cyc, n); th<8><<<1, 512>>>(o, cyc, n); th<9><<<1, 512>>>(o, cyc, n);
}
