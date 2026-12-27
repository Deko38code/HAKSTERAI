// Partial-sum hand-off under load: warp 0 of every CTA streams weights (bulk copies, a 7-stage ring) while warps 1-4 add a 128 x 16 tile of
// u64 sums (one part) every `gap` us; thread 32 then polls the tile's last word until it shows the part. Reports issue and visible times.
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;
DI u64 now() { u64 t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory"); return t; }
constexpr int NS = 7, SZ = 18432;
__global__ void __launch_bounds__(160, 1) redc(const uint8_t* w, size_t wbytes, u64* y, int M, int stream, int rounds, int v, u64* out, int* stop) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ alignas(8) uint64_t full[NS];
  const int c = blockIdx.x, th = threadIdx.x;
  if (th == 0) { for (int i = 0; i < NS; i++) mbar_init(&full[i], 1); asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory"); }
  __syncthreads();
  if (th < 32) {
    if (!stream || th) return;
    const uint64_t pol = evict_first();
    size_t off = (size_t)c * SZ * 97;
    uint32_t n = 0;
    while (!*(volatile int*)stop) {
      for (int k = 0; k < 32; k++, n++) {
        const int i = n % NS;
        if (n >= NS) mbar_wait(&full[i], ((n / NS) - 1) & 1);
        if (stream > 1 && n >= (uint32_t)stream) mbar_wait(&full[(n - stream) % NS], ((n - stream) / NS) & 1);
        mbar_expect(&full[i], SZ); bulk_load(ring + i * SZ, w + off, SZ, &full[i], pol);
        off += SZ; if (off + SZ > wbytes) off = 0;
      }
    }
    for (uint32_t m = n > NS ? n - NS : 0; m < n; m++) mbar_wait(&full[m % NS], (m / NS) & 1);
    return;
  }
  const int r = th - 32;
  for (int k = 0; k < rounds; k++) {
    asm volatile("bar.sync 1, 128;" ::: "memory");
    const int tile = (c * rounds + k) % (M / 128), row = tile * 128 + r;
    u64* p = y + row;
    const u64 t0 = now();
    if (v == 0) for (int t = 0; t < 16; t++) asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p + (size_t)t * M), "l"(257ull) : "memory");
    else if (v == 1) for (int t = 0; t < 16; t++) asm volatile("red.relaxed.gpu.global.add.f32 [%0], %1;" ::"l"(reinterpret_cast<float*>(p) + (size_t)t * M), "f"(1.0f) : "memory");
    else for (int t = 0; t < 16; t++) asm volatile("st.global.cg.u64 [%0], %1;" ::"l"(p + (size_t)t * M), "l"((u64)(k + 1) * 257ull) : "memory");
    const u64 t1 = now();
    asm volatile("bar.sync 1, 128;" ::: "memory");
    if (r == 0) {
      const u64* last = y + (size_t)15 * M + tile * 128 + 127;
      const uint32_t* lastf = reinterpret_cast<const uint32_t*>(y + tile * 128 + 127) + (size_t)15 * M;
      u64 x;
      if (v == 0) do asm volatile("ld.relaxed.gpu.global.u64 %0, [%1];" : "=l"(x) : "l"(last) : "memory"); while ((x & 255) == 0);
      else if (v == 2) do asm volatile("ld.relaxed.gpu.global.u64 %0, [%1];" : "=l"(x) : "l"(last) : "memory"); while (x != (u64)(k + 1) * 257ull);
      else { uint32_t z; do asm volatile("ld.relaxed.gpu.global.u32 %0, [%1];" : "=r"(z) : "l"(lastf) : "memory"); while (z == 0); }
      const u64 t2 = now();
      out[(c * rounds + k) * 2] = t1 - t0, out[(c * rounds + k) * 2 + 1] = t2 - t0;
      for (int i = 0; i < 20; i++) __nanosleep(1000);
    }
  }
  if (r == 0 && c == 0) { for (int i = 0; i < 5; i++) __nanosleep(1000); atomicExch(stop, 1); }
}
extern "C" int redc_run(const void* w, size_t wb, void* y, int M, int stream, int rounds, int v, void* out, int* stop, int nc) {
  cudaFuncSetAttribute(redc, cudaFuncAttributeMaxDynamicSharedMemorySize, NS * SZ);
  redc<<<nc, 160, NS * SZ>>>((const uint8_t*)w, wb, (u64*)y, M, stream, rounds, v, (u64*)out, stop);
  return (int)cudaDeviceSynchronize();
}
