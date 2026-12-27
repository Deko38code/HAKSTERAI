// L2 vs DRAM streaming microbenchmark: TMA bulk loads through an NS-stage shared-memory ring (one producer lane, one consumer lane per CTA).
#include <cstdint>
#include <cuda_runtime.h>
#define DI __device__ __forceinline__
constexpr int NS = 8;
DI uint32_t sa(const void* p) { return (uint32_t)__cvta_generic_to_shared(p); }
DI void mb_init(uint64_t* b, int n) { asm volatile("mbarrier.init.shared::cta.b64 [%0], %1;" ::"r"(sa(b)), "r"(n) : "memory"); }
DI void mb_expect(uint64_t* b, uint32_t tx) { asm volatile("mbarrier.arrive.expect_tx.shared::cta.b64 _, [%0], %1;" ::"r"(sa(b)), "r"(tx) : "memory"); }
DI void mb_arrive(uint64_t* b) { asm volatile("mbarrier.arrive.shared::cta.b64 _, [%0];" ::"r"(sa(b)) : "memory"); }
DI void mb_wait(uint64_t* b, uint32_t ph) {
  asm volatile("{\n .reg .pred p;\n W: mbarrier.try_wait.parity.shared::cta.b64 p, [%0], %1;\n @!p bra W;\n}" ::"r"(sa(b)), "r"(ph) : "memory");
}
__global__ void __launch_bounds__(64, 1) stream(const uint8_t* src, size_t per, int chunk, uint64_t* sink, int pol) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ uint64_t full[NS], empty[NS];
  if (threadIdx.x == 0) {
    for (int i = 0; i < NS; i++) mb_init(&full[i], 1), mb_init(&empty[i], 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  __syncthreads();
  const uint8_t* base = src + blockIdx.x * per;
  const int n = (int)(per / chunk);
  uint64_t pf, pl;
  asm volatile("createpolicy.fractional.L2::evict_first.b64 %0, 1.0;" : "=l"(pf));
  asm volatile("createpolicy.fractional.L2::evict_last.b64 %0, 1.0;" : "=l"(pl));
  if (threadIdx.x == 0) {
    for (int i = 0; i < n; i++) {
      const int s = i % NS;
      if (i >= NS) mb_wait(&empty[s], ((i / NS) - 1) & 1);
      mb_expect(&full[s], chunk);
      if (pol == 0)
        asm volatile("cp.async.bulk.shared::cluster.global.mbarrier::complete_tx::bytes [%0], [%1], %2, [%3];" ::"r"(sa(ring + s * chunk)), "l"(base + (size_t)i * chunk), "r"(chunk), "r"(sa(&full[s])) : "memory");
      else
        asm volatile("cp.async.bulk.shared::cluster.global.mbarrier::complete_tx::bytes.L2::cache_hint [%0], [%1], %2, [%3], %4;" ::"r"(sa(ring + s * chunk)), "l"(base + (size_t)i * chunk), "r"(chunk), "r"(sa(&full[s])), "l"(pol == 1 ? pf : pl) : "memory");
    }
  } else if (threadIdx.x == 32) {
    uint64_t acc = 0;
    for (int i = 0; i < n; i++) {
      const int s = i % NS;
      mb_wait(&full[s], (i / NS) & 1);
      acc += *reinterpret_cast<volatile uint32_t*>(ring + s * chunk);
      mb_arrive(&empty[s]);
    }
    sink[blockIdx.x] = acc;
  }
}
__global__ void prefetch(const uint8_t* src, size_t bytes, int chunk) {
  const size_t n = bytes / chunk;
  for (size_t i = blockIdx.x * blockDim.x + threadIdx.x; i < n; i += (size_t)gridDim.x * blockDim.x)
    asm volatile("cp.async.bulk.prefetch.L2.global [%0], %1;" ::"l"(src + i * chunk), "r"(chunk) : "memory");
}
extern "C" int l2s_stream(const uint8_t* src, size_t bytes, int nctas, int chunk, uint64_t* sink, int pol, cudaStream_t st) {
  const size_t per = bytes / nctas / chunk * chunk;
  cudaFuncSetAttribute(stream, cudaFuncAttributeMaxDynamicSharedMemorySize, NS * chunk);
  stream<<<nctas, 64, NS * chunk, st>>>(src, per, chunk, sink, pol);
  return (int)cudaGetLastError();
}
extern "C" int l2s_prefetch(const uint8_t* src, size_t bytes, int nctas, int threads, int chunk, cudaStream_t st) {
  prefetch<<<nctas, threads, 0, st>>>(src, bytes, chunk);
  return (int)cudaGetLastError();
}
