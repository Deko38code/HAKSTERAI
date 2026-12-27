// One 128-row tile of NVFP4 weights times N columns of NVFP4 activations on the tensor cores (tcgen05 kind::mxf4nvf4, block 16),
// K = 256 per stage: checks the operand and scale layouts for N = 16 and 64.
#include "dev.cuh"
using namespace q4;

// A stage: weights 128 rows x 256 values (16384 bytes, as q4k.pack_nv) and their scales (2048), then B: N rows x 256 values
// ([row group of 8][k step][2][8 rows][16 B], 1024 bytes a row group) and B's scales (4 k steps x 512 bytes, 128-row basic blocks).
template <int N>
struct L {
  static constexpr int A = 16384 + 2048, B = N / 8 * 1024, SB = 2048, STAGE = A + B + SB;
  static constexpr uint32_t IDESC = (1u << 7) | (1u << 10) | ((uint32_t)(N >> 3) << 17) | (8u << 24);
};
DI uint64_t desc_bn(uint32_t s) { return ((uint64_t)((1024u >> 4) | (1u << 14)) << 32) | ((s >> 4) & 0x3FFF) | ((128u >> 4) << 16); }

template <int N>
__global__ void __launch_bounds__(128, 1) knv(const uint8_t* __restrict__ st, int S, float* out) {
  extern __shared__ __align__(1024) uint8_t sm[];
  __shared__ alignas(8) uint64_t full, done;
  __shared__ uint32_t tmem;
  const int warp = threadIdx.x >> 5, lane = threadIdx.x & 31;
  constexpr int SZ = L<N>::STAGE;
  if (threadIdx.x == 0) { mbar_init(&full, 1); mbar_init(&done, 1); asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory"); }
  if (warp == 0) tc_alloc(&tmem, 256);
  tc_before(); __syncthreads(); tc_after();
  const uint32_t tm = tmem, acc = tm, sfa = tm + 128, sfb = tm + 160;
  if (warp == 1) {
    const int issue = elect_lane();
    for (int s = 0; s < S; ++s) {
      if (issue) { mbar_expect(&full, SZ); bulk_load(sm, st + (size_t)s * SZ, SZ, &full, evict_first()); }
      mbar_wait(&full, s & 1);
      tc_after();
      const uint32_t a0 = sa(sm), b0 = a0 + L<N>::A, sb0 = b0 + L<N>::B;
#pragma unroll
      for (int q = 0; q < 4; q++) { tc_cp_sf(sfa + 4 * q, a0 + 16384 + 512 * q, issue); tc_cp_sf(sfb + 4 * q, sb0 + 512 * q, issue); }
#pragma unroll
      for (int q = 0; q < 4; q++) {
        const uint64_t da = desc_a(a0 + q * A_STEP), db = desc_bn(b0 + q * B_STEP);
        asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n"
                     " @q tcgen05.mma.cta_group::1.kind::mxf4nvf4.block_scale.block16 [%0], %1, %2, %3, [%6], [%7], p;\n}\n"
                     ::"r"(acc), "l"(da), "l"(db), "r"(L<N>::IDESC), "r"((s | q) ? 1 : 0), "r"(issue), "r"(sfa + 4 * q), "r"(sfb + 4 * q) : "memory");
      }
      tc_commit_if(&done, issue);
      mbar_wait(&done, s & 1);  // the stage's smem is reused by the next copy
    }
  }
  __syncthreads();
  tc_after();
  // epilogue: row 32 w + lane, N columns
#pragma unroll
  for (int c = 0; c < N; c += 8) {
    float v[8];
    tc_ld8(tm + ((uint32_t)(warp * 32) << 16) + c, v);
#pragma unroll
    for (int i = 0; i < 8; i++) out[(warp * 32 + lane) * N + c + i] = v[i];
  }
  tc_before(); __syncthreads(); tc_after();
  if (warp == 0) tc_free(tm, 256);
}

extern "C" int knv_run(const void* st, int S, float* out, int N) {
  auto go = [&](auto k, int sz) {
    cudaFuncSetAttribute(k, cudaFuncAttributeMaxDynamicSharedMemorySize, sz);
    k<<<1, 128, sz>>>((const uint8_t*)st, S, out);
    return (int)cudaDeviceSynchronize();
  };
  if (N == 16) return go(knv<16>, L<16>::STAGE);
  if (N == 64) return go(knv<64>, L<64>::STAGE);
  return -1;
}
