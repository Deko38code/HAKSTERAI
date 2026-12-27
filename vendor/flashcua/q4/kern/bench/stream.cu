// How fast can 144 SMs stream weights into shared memory? One CTA per SM, a ring of stages, no computation.
#include "../dev.cuh"
#include <cuda.h>
#include <cstdio>
#include <vector>
using namespace q4;
namespace {
struct A { const uint8_t* w; const uint32_t* order; int per, nst, ring, bytes, split, pol, tens; unsigned long long rows; };
DI void tma2d(uint32_t s, const CUtensorMap* m, int x, int y, uint64_t* bar, uint64_t pol) {
  asm volatile("cp.async.bulk.tensor.2d.shared::cluster.global.mbarrier::complete_tx::bytes.L2::cache_hint [%0], [%1, {%2, %3}], [%4], %5;" ::"r"(s), "l"(m), "r"(x), "r"(y),
               "r"(sa(bar)), "l"(pol) : "memory");
}
__global__ void k(const __grid_constant__ A a, const __grid_constant__ CUtensorMap map) {
  extern __shared__ __align__(1024) uint8_t sm[];
  __shared__ __align__(8) uint64_t full[32];
  if (threadIdx.x == 0) {
    for (int i = 0; i < a.ring; i++) mbar_init(&full[i], 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
    const uint64_t pol = a.pol ? evict_first() : evict_normal();
    for (int i = 0; i < a.nst + a.ring; i++) {
      const int s = i % a.ring;
      if (i >= a.ring) mbar_wait(&full[s], ((i / a.ring) - 1) & 1);
      if (i >= a.nst) continue;
      mbar_expect(&full[s], a.bytes);
      const uint32_t b = a.order[blockIdx.x * a.nst + i];
      uint8_t* d = sm + s * a.bytes;
      if (a.tens) tma2d(sa(d), &map, 0, b * 128, &full[s], pol);
      else {
        const uint8_t* g = a.w + (size_t)b * a.bytes;
        const int part = a.bytes / a.split;
        for (int q = 0; q < a.split; q++) bulk_load(d + q * part, g + q * part, part, &full[s], pol);
      }
    }
  }
  __syncthreads();
}
}  // namespace
extern "C" double stream_bench(const void* w, const void* order, int nst, int ring, int bytes, int split, int pol, int tens, unsigned long long rows, int nsm) {
  A a{(const uint8_t*)w, (const uint32_t*)order, 0, nst, ring, bytes, split, pol, tens, rows};
  CUtensorMap m{};
  if (tens) {  // rows of 128 bytes (the blocks' rows): box 128 rows
    cuuint64_t dims[2] = {128, rows}; cuuint64_t str[1] = {128}; cuuint32_t box[2] = {128, 128}, el[2] = {1, 1};
    if (cuTensorMapEncodeTiled(&m, CU_TENSOR_MAP_DATA_TYPE_UINT8, 2, (void*)w, dims, str, box, el, CU_TENSOR_MAP_INTERLEAVE_NONE, CU_TENSOR_MAP_SWIZZLE_128B, CU_TENSOR_MAP_L2_PROMOTION_NONE,
                               CU_TENSOR_MAP_FLOAT_OOB_FILL_NONE)) return -1;
  }
  cudaFuncSetAttribute(k, cudaFuncAttributeMaxDynamicSharedMemorySize, ring * bytes);
  double best = 1e9;
  for (int r = 0; r < 6; r++) {
    cudaEvent_t e0, e1; cudaEventCreate(&e0); cudaEventCreate(&e1);
    cudaLaunchConfig_t c{}; c.gridDim = dim3(nsm); c.blockDim = dim3(32); c.dynamicSmemBytes = ring * bytes;
    cudaEventRecord(e0); if (cudaLaunchKernelEx(&c, k, a, m)) return -2; cudaEventRecord(e1); cudaEventSynchronize(e1);
    float ms; cudaEventElapsedTime(&ms, e0, e1); if (ms < best) best = ms;
  }
  return best;
}
