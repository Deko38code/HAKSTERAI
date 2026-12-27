// Latencies of the primitives the layer kernel's hand-offs are made of, with and without the other SMs streaming weights at full speed.
// CTA 0 probes (thread 0), CTA 1 answers (thread 0); CTAs 2.. stream (bulk copies through a ring, like the layer kernel) while `run`.
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;
DI u64 now() { u64 t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory"); return t; }
DI uint32_t ldr(const uint32_t* p) { uint32_t v; asm volatile("ld.relaxed.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory"); return v; }
DI uint32_t lda(const uint32_t* p) { uint32_t v; asm volatile("ld.acquire.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory"); return v; }
DI void str(uint32_t* p, uint32_t v) { asm volatile("st.relaxed.gpu.global.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory"); }
DI void strel(uint32_t* p, uint32_t v) { asm volatile("st.release.gpu.global.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory"); }
DI void red64(u64* p, u64 v) { asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p), "l"(v) : "memory"); }
DI u64 ld64r(const u64* p) { u64 v; asm volatile("ld.relaxed.gpu.global.u64 %0, [%1];" : "=l"(v) : "l"(p) : "memory"); return v; }

constexpr int NS = 7, SZ = 18432;
struct A {
  const uint8_t* w; size_t wbytes;
  uint32_t *flag, *chase, *res; u64* acc;
  volatile int* stop;
  int nchase;
};
__global__ void __launch_bounds__(128, 1) lat(const __grid_constant__ A a, int load) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ alignas(8) uint64_t full[NS];
  const int c = blockIdx.x, th = threadIdx.x;
  if (c >= 2) {
    if (!load || th != 0) return;
    for (int i = 0; i < NS; i++) mbar_init(&full[i], 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
    const uint64_t pol = evict_first();
    size_t off = (size_t)(c - 2) * SZ * 64;
    uint32_t n = 0;
    while (true) {
      for (int k = 0; k < 64; k++, n++) {
        const int i = n % NS;
        if (n >= NS) mbar_wait(&full[i], ((n / NS) - 1) & 1);
        mbar_expect(&full[i], SZ);
        bulk_load(ring + i * SZ, a.w + off, SZ, &full[i], pol);
        off += SZ; if (off + SZ > a.wbytes) off = 0;
      }
      if (*a.stop) break;
    }
    for (uint32_t m = n - NS; m < n; m++) mbar_wait(&full[m % NS], (m / NS) & 1);
    return;
  }
  if (th != 0) return;
  if (c == 1) {  // answer: wait for flag[0] == k, then set flag[16] = k (release / relaxed variants)
    for (uint32_t k = 1; k <= 64; k++) {
      while (lda(a.flag) != k) {}
      if (k <= 32) strel(a.flag + 32, k); else str(a.flag + 32, k);
    }
    return;
  }
  // ---- probes (CTA 0)
  for (int i = 0; i < 2000; i++) __nanosleep(1000);  // ~2 ms: the stream is running
  uint32_t* r = a.res;
  // 1. pointer chase in L2 (relaxed .gpu loads): ns per load
  {
    uint32_t j = 0; u64 t0 = now();
    for (int i = 0; i < 64; i++) j = ldr(a.chase + j);
    r[0] = (uint32_t)((now() - t0) / 64) + (j == 12345678u);
  }
  // 2. the same, acquire loads
  {
    uint32_t j = 0; u64 t0 = now();
    for (int i = 0; i < 64; i++) j = lda(a.chase + j);
    r[1] = (uint32_t)((now() - t0) / 64) + (j == 12345678u);
  }
  // 3. round trip to CTA 1: st.release flag, CTA 1 sees it (acquire poll) and answers with st.release; we poll (acquire)
  {
    u64 t0 = now();
    for (uint32_t k = 1; k <= 32; k++) { strel(a.flag, k); while (lda(a.flag + 32) != k) {} }
    r[2] = (uint32_t)((now() - t0) / 32);
    t0 = now();
    for (uint32_t k = 33; k <= 64; k++) { str(a.flag, k); while (ldr(a.flag + 32) != k) {} }
    r[3] = (uint32_t)((now() - t0) / 32);
  }
  // 4. red.add.u64 then poll the word until it has changed
  {
    u64 t0 = now();
    for (int k = 0; k < 32; k++) { const u64 v0 = ld64r(a.acc); red64(a.acc, 1); while (ld64r(a.acc) == v0) {} }
    r[4] = (uint32_t)((now() - t0) / 32);
  }
  // 5. 16 reds to 16 lines, then a release store (MEMBAR): the time the release store takes to issue
  {
    u64 t0 = now();
    for (int k = 0; k < 32; k++) {
      for (int e = 0; e < 16; e++) red64(a.acc + 64 + e * 16, 1);
      strel(a.flag + 64, k);
    }
    r[5] = (uint32_t)((now() - t0) / 32);
  }
  // 6. fence.proxy.async.global, fence.acq_rel.gpu, fence.sc.gpu alone
  {
    u64 t0 = now();
    for (int k = 0; k < 32; k++) asm volatile("fence.proxy.async.global;" ::: "memory");
    r[6] = (uint32_t)((now() - t0) / 32);
    t0 = now();
    for (int k = 0; k < 32; k++) asm volatile("fence.acq_rel.gpu;" ::: "memory");
    r[7] = (uint32_t)((now() - t0) / 32);
    t0 = now();
    for (int k = 0; k < 32; k++) asm volatile("fence.sc.gpu;" ::: "memory");
    r[8] = (uint32_t)((now() - t0) / 32);
  }
  // 7. an HBM load (a weight line not read for a while: far into the buffer, relaxed)
  {
    u64 t0 = now(); uint32_t s = 0;
    for (int k = 0; k < 32; k++) s += ldr(reinterpret_cast<const uint32_t*>(a.w + a.wbytes - (size_t)(k + 1) * 1048576 * 7 - 4096));
    r[9] = (uint32_t)((now() - t0) / 32) + (s == 12345678u);
  }
  *a.stop = 1;
}
extern "C" int lat_run(const void* w, size_t wbytes, uint32_t* flag, uint32_t* chase, uint32_t* res, u64* acc, int* stop, int load, int nc) {
  A a{(const uint8_t*)w, wbytes, flag, chase, res, acc, stop, 0};
  cudaFuncSetAttribute(lat, cudaFuncAttributeMaxDynamicSharedMemorySize, NS * SZ);
  lat<<<nc, 128, NS * SZ>>>(a, load);
  return (int)cudaDeviceSynchronize();
}
