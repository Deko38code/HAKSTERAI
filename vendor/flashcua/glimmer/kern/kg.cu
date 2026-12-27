// A streaming NVFP4 x NVFP4 GEMM on the tensor cores: y[N][M] += W[M][K] x[N][K]^T, one CTA per SM. The (128-row tile, 256-K stage)
// pairs are split evenly over the CTAs in tile-major order; a CTA's stages flow through a ring in shared memory (weights from W, the
// matching slice of x from B), one thread issues the products into two tensor-memory accumulators, four warps read them out.
// Warps: 0 stream, 1 tensor cores, 2-5 epilogue.
#include "dev.cuh"
using namespace q4;

#ifndef KG_NS
#define KG_NS 6
#endif
template <int N>
struct L {
  static constexpr int A = 16384 + 2048, B = N / 8 * 1024 + 2048, STAGE = A + B;
  static constexpr uint32_t IDESC = (1u << 7) | (1u << 10) | ((uint32_t)(N >> 3) << 17) | (8u << 24);
};
DI uint64_t desc_bn(uint32_t s) { return ((uint64_t)((1024u >> 4) | (1u << 14)) << 32) | ((s >> 4) & 0x3FFF) | ((128u >> 4) << 16); }
struct Ring {
  uint32_t n = 0, i = 0, ph = 0;
  DI void next(uint32_t size) { n++; if (++i == size) i = 0, ph ^= 1; }
};
struct Args {
  const uint8_t* W;  // [M / 128][K / 256][18432]
  const uint8_t* B;  // [K / 256][N / 8 * 1024 + 2048]
  float* y;          // [N][M], added to
  float ws;          // the weights' global scale
  int M, K;
};

template <int N, int NS>
__global__ void __launch_bounds__(192, 1) kg(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ alignas(8) uint64_t full[NS], empty[NS], af[2], ae[2];
  __shared__ uint32_t tmem;
  constexpr int SZ = L<N>::STAGE;
  const int warp = threadIdx.x >> 5, lane = threadIdx.x & 31, c = blockIdx.x, NC = gridDim.x;
  const int KS = a.K / 256, U = a.M / 128 * KS, u0 = (int)((long long)U * c / NC), u1 = (int)((long long)U * (c + 1) / NC);
  if (threadIdx.x == 0) {
    for (int i = 0; i < NS; i++) mbar_init(&full[i], 1), mbar_init(&empty[i], 1);
    for (int i = 0; i < 2; i++) mbar_init(&af[i], 1), mbar_init(&ae[i], 128);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  if (warp == 1) tc_alloc(&tmem, 256);
  tc_before(); __syncthreads(); tc_after();
  const uint32_t tm = tmem;
  if (warp == 0) {  // ---- stream
    const int issue = elect_lane();
    const uint64_t once = evict_first(), keep = evict_normal();
    Ring r;
    for (int u = u0; u < u1; ++u, r.next(NS)) {
      if (r.n >= NS) mbar_wait(&empty[r.i], r.ph ^ 1);
      uint8_t* s = ring + r.i * SZ;
      mbar_expect_if(sa(&full[r.i]), SZ, issue);
      bulk_load_if(sa(s), (uint64_t)(a.W + (size_t)u * L<N>::A), L<N>::A, sa(&full[r.i]), once, issue);
      bulk_load_if(sa(s + L<N>::A), (uint64_t)(a.B + (size_t)(u % KS) * L<N>::B), L<N>::B, sa(&full[r.i]), keep, issue);
    }
  } else if (warp == 1) {  // ---- tensor cores
    const int issue = elect_lane();
    const uint32_t sfa = tm + 128, sfb = tm + 160;
    Ring r;
    int seg = 0;
    for (int u = u0; u < u1; ++seg) {
      const int end = min(u1, (u / KS + 1) * KS), j = seg & 1;
      if (seg >= 2) mbar_wait(&ae[j], ((seg >> 1) - 1) & 1), tc_after();
      const uint32_t acc = tm + j * 64;
      for (int first = u; u < end; ++u, r.next(NS)) {
        mbar_wait(&full[r.i], r.ph);
        tc_after();
        const uint32_t a0 = sa(ring + r.i * SZ), b0 = a0 + L<N>::A, sb0 = b0 + N / 8 * 1024;
#pragma unroll
        for (int q = 0; q < 4; q++) tc_cp_sf(sfa + 4 * q, a0 + 16384 + 512 * q, issue), tc_cp_sf(sfb + 4 * q, sb0 + 512 * q, issue);
#pragma unroll
        for (int q = 0; q < 4; q++)
          asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n"
                       " @q tcgen05.mma.cta_group::1.kind::mxf4nvf4.block_scale.block16 [%0], %1, %2, %3, [%6], [%7], p;\n}\n"
                       ::"r"(acc), "l"(desc_a(a0 + q * A_STEP)), "l"(desc_bn(b0 + q * B_STEP)), "r"(L<N>::IDESC), "r"((u != first || q) ? 1 : 0), "r"(issue),
                       "r"(sfa + 4 * q), "r"(sfb + 4 * q) : "memory");
        tc_commit_if(&empty[r.i], issue);
      }
      tc_commit_if(&af[j], issue);
    }
  } else {  // ---- epilogue: TMEM lane quadrant (warp % 4)
    const int qd = warp & 3, row = qd * 32 + lane;
    int seg = 0;
    for (int u = u0; u < u1; ++seg) {
      const int tile = u / KS, end = min(u1, (tile + 1) * KS), j = seg & 1;
      u = end;
      mbar_wait(&af[j], (seg >> 1) & 1);
      tc_after();
      float v[N];
#pragma unroll
      for (int n = 0; n < N; n += 8) {
        float w[8];
        tc_ld8(tm + ((uint32_t)(qd * 32) << 16) + j * 64 + n, w);
#pragma unroll
        for (int i = 0; i < 8; i++) v[n + i] = w[i];
      }
      tc_before();
      mbar_arrive(&ae[j]);
      float* y = a.y + tile * 128 + row;
#pragma unroll
      for (int n = 0; n < N; n++) asm volatile("red.relaxed.gpu.global.add.f32 [%0], %1;" ::"l"(y + (size_t)n * a.M), "f"(v[n] * a.ws) : "memory");
    }
  }
  tc_before(); __syncthreads(); tc_after();
  if (warp == 1) tc_free(tm, 256);
}

template <int N>
static int go(const Args& a, int ctas, cudaStream_t st) {
  constexpr int sz = L<N>::STAGE * KG_NS;
  static const cudaError_t set = cudaFuncSetAttribute(kg<N, KG_NS>, cudaFuncAttributeMaxDynamicSharedMemorySize, sz);
  if (set) return (int)set;
  kg<N, KG_NS><<<ctas, 192, sz, st>>>(a);
  return (int)cudaGetLastError();
}
extern "C" int kg_run(const void* W, const void* B, float* y, float ws, int M, int K, int N, int ctas, void* stream) {
  Args a{(const uint8_t*)W, (const uint8_t*)B, y, ws, M, K};
  if (N == 16) return go<16>(a, ctas, (cudaStream_t)stream);
  if (N == 64) return go<64>(a, ctas, (cudaStream_t)stream);
  return -1;
}
