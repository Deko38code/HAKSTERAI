// Instruction fetch under load: warp 0 streams weights (bulk copies, `infl` stages in flight) while warp 1 runs a straight-line block of
// ~NI independent-ish ALU instructions three times (cold, then warm), stamping each pass.
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;
DI u64 now() { u64 t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory"); return t; }
constexpr int NS = 7, SZ = 18432;
DI void block(float (&v)[16]) {  // 16 independent chains
#pragma unroll
  for (int K = 0; K < 200; K++)
#pragma unroll
    for (int j = 0; j < 16; j++) v[j] = fmaf(v[j], 1.0001f + K * 1e-7f, j * 1e-3f + K * 1e-6f);
}
__global__ void __launch_bounds__(64, 1) icb(const uint8_t* w, size_t wbytes, int stream, int infl, u64* out, int* stop, float* sink) {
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
        if (n >= (uint32_t)infl) mbar_wait(&full[(n - infl) % NS], ((n - infl) / NS) & 1);
        mbar_expect(&full[i], SZ); bulk_load(ring + i * SZ, w + off, SZ, &full[i], pol);
        off += SZ; if (off + SZ > wbytes) off = 0;
      }
    }
    for (uint32_t m = n > NS ? n - NS : 0; m < n; m++) mbar_wait(&full[m % NS], (m / NS) & 1);
    return;
  }
  for (int i = 0; i < 20; i++) __nanosleep(1000);  // (the stream reaches its rate)
  float v[16];
  for (int j = 0; j < 16; j++) v[j] = th + j;
  u64 t[4];
#pragma unroll 1
  for (int rep = 0; rep < 3; rep++) {
    t[rep] = now();
    block(v);
    __syncwarp();
  }
  t[3] = now();
  if (th == 32) for (int k = 0; k < 3; k++) out[c * 3 + k] = t[k + 1] - t[k];
  float z = 0.0f;
  for (int j = 0; j < 16; j++) z += v[j];
  sink[c * 64 + th] = z;
  if (th == 32 && c == 0) { for (int i = 0; i < 5; i++) __nanosleep(1000); atomicExch(stop, 1); }
}
extern "C" int icb_run(const void* w, size_t wb, int stream, int infl, void* out, int* stop, void* sink, int nc) {
  cudaFuncSetAttribute(icb, cudaFuncAttributeMaxDynamicSharedMemorySize, NS * SZ);
  icb<<<nc, 64, NS * SZ>>>((const uint8_t*)w, wb, stream, infl, (u64*)out, stop, (float*)sink);
  return (int)cudaDeviceSynchronize();
}
