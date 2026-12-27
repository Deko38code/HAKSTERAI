// Bulk-copy read rate of the streaming SMs: L2-resident (the same S bytes read again) vs cold (fresh bytes), INFL stages of 18 KB in flight,
// and after an L2 prefetch of the next S bytes.
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;
DI u64 now() { u64 t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory"); return t; }
constexpr int NS = 8, SZ = 18432;
// mode 0: read [off, off + S); mode 1: prefetch [off, off + S) to L2 (no read)
__global__ void __launch_bounds__(32, 1) lb(const uint8_t* w, size_t off, size_t S, int infl, int mode, u64* out) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ alignas(8) uint64_t full[NS];
  const int c = blockIdx.x, nc = gridDim.x;
  if (threadIdx.x) return;
  for (int i = 0; i < NS; i++) mbar_init(&full[i], 1);
  asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  const size_t per = S / nc / SZ;  // stages per CTA
  const uint8_t* p = w + off + (size_t)c * per * SZ;
  const u64 t0 = now();
  if (mode == 1) {
    for (size_t n = 0; n < per; n++) asm volatile("cp.async.bulk.prefetch.L2.global [%0], %1;" ::"l"(p + n * SZ), "r"(SZ) : "memory");
  } else {
    const uint64_t pol = evict_first();
    for (uint32_t n = 0; n < per; n++) {
      const int i = n % NS;
      if (n >= NS) mbar_wait(&full[i], ((n / NS) - 1) & 1);
      if (n >= (uint32_t)infl) mbar_wait(&full[(n - infl) % NS], ((n - infl) / NS) & 1);
      mbar_expect(&full[i], SZ); bulk_load(ring + i * SZ, p + (size_t)n * SZ, SZ, &full[i], pol);
    }
    for (uint32_t m = per > NS ? per - NS : 0; m < per; m++) mbar_wait(&full[m % NS], (m / NS) & 1);
  }
  out[c] = now() - t0;
}
extern "C" int lb_run(const void* w, size_t off, size_t S, int infl, int mode, int nc, void* out) {
  cudaFuncSetAttribute(lb, cudaFuncAttributeMaxDynamicSharedMemorySize, NS * SZ);
  lb<<<nc, 32, NS * SZ>>>((const uint8_t*)w, off, S, infl, mode, (u64*)out);
  return (int)cudaGetLastError();
}
