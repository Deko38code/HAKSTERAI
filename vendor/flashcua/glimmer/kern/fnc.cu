// Fence cost with this SM's own bulk loads in flight: warp 0 streams weights (bulk copies, `infl` stages in flight; stream = 0: idle), warp 1
// times fence.acq_rel.gpu alone, after 16 stores, and a red.release, 20 times each.
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;
DI u64 now() { u64 t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory"); return t; }
constexpr int NS = 7, SZ = 18432;
__global__ void __launch_bounds__(64, 1) fnc(const uint8_t* w, size_t wbytes, int stream, int infl, u64* out, int* stop, uint32_t* buf, int nidle) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ alignas(8) uint64_t full[NS];
  const int c = blockIdx.x, th = threadIdx.x;
  if (th == 0) { for (int i = 0; i < NS; i++) mbar_init(&full[i], 1); asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory"); }
  __syncthreads();
  if (th < 32) {
    if (!stream || th || c < nidle) return;
    const uint64_t pol = evict_first();
    size_t off = (size_t)c * SZ * 97;
    uint32_t n = 0;
    while (!*(volatile int*)stop) {
      for (int k = 0; k < 32; k++, n++) {
        const int i = n % NS;
        if (n >= NS) mbar_wait(&full[i], ((n / NS) - 1) & 1);
        if (n >= (uint32_t)infl) mbar_wait(&full[(n - infl) % NS], ((n - infl) / NS) & 1);
        mbar_expect(&full[i], SZ); bulk_load(ring + i * SZ, w + off, SZ, &full[i], pol);
        off += SZ; if (off + SZ > wbytes) off = 0;
      }
    }
    for (uint32_t m = n > NS ? n - NS : 0; m < n; m++) mbar_wait(&full[m % NS], (m / NS) & 1);
    return;
  }
  for (int i = 0; i < 20; i++) __nanosleep(1000);
  u64 acc[5] = {0, 0, 0, 0, 0};
  uint32_t* p = buf + (size_t)c * 4096 + (th - 32) * 4;
  for (int r = 0; r < 20; r++) {
    u64 t0 = now();
    asm volatile("fence.acq_rel.gpu;" ::: "memory");
    u64 t1 = now();
    acc[0] += t1 - t0;
    for (int k = 0; k < 16; k++) asm volatile("st.global.v4.u32 [%0], {%1, %1, %1, %1};" ::"l"(p + k * 128), "r"(r) : "memory");
    t0 = now();
    asm volatile("fence.acq_rel.gpu;" ::: "memory");
    t1 = now();
    acc[1] += t1 - t0;
    t0 = now();
    asm volatile("red.release.gpu.global.add.u32 [%0], 1;" ::"l"(buf + 4096 * 200 + c) : "memory");
    asm volatile("fence.acq_rel.gpu;" ::: "memory");
    t1 = now();
    acc[2] += t1 - t0;
    uint32_t v;
    t0 = now();
    asm volatile("ld.acquire.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(buf + 4096 * 205 + c) : "memory");
    if (v == 12345) buf[0] = 1;
    t1 = now();
    acc[3] += t1 - t0;
    t0 = now();
    asm volatile("ld.relaxed.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(buf + 4096 * 205 + c + 1) : "memory");
    if (v == 12345) buf[0] = 1;
    t1 = now();
    acc[4] += t1 - t0;
    for (int i = 0; i < 2; i++) __nanosleep(1000);
  }
  if (th == 32) for (int k = 0; k < 5; k++) out[c * 5 + k] = acc[k] / 20;
  if (th == 32 && c == 0) { for (int i = 0; i < 5; i++) __nanosleep(1000); atomicExch(stop, 1); }
}
extern "C" int fnc_run(const void* w, size_t wb, int stream, int infl, void* out, int* stop, void* buf, int nc, int nidle) {
  cudaFuncSetAttribute(fnc, cudaFuncAttributeMaxDynamicSharedMemorySize, NS * SZ);
  fnc<<<nc, 64, NS * SZ>>>((const uint8_t*)w, wb, stream, infl, (u64*)out, stop, (uint32_t*)buf, nidle);
  return (int)cudaDeviceSynchronize();
}
