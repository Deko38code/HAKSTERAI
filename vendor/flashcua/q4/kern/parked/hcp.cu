// Qwen4's gated-residual boundary for prefills (hundreds to thousands of tokens) on sm_103, three kernels:
//   A  h' = h + 2 sigmoid(inj / 4) (out + sigmoid(gate) shared); the down product of h' (1 + norm) per half stream, without the streams' RMS scales
//   C  the halves' sums x the RMS scales -> low-rank rows (silu), injection logits, scales
//   B  the up product; y = mean over streams of sigmoid(up) x h' x scale x (1 + norm)
// The normalized state (4 x 2048 columns a token) is never stored: its scale only depends on token and stream, so it moves out of the products.
#include "dev.cuh"
using namespace q4;
namespace {
constexpr int NC = 144, H = 2048, D = 8192, RK = 256, ND = 264, MT = 128;  // most CTAs, columns, down rows (256 + 4, padded), tokens a tile
DI float f(bf16 x) { return __bfloat162float(x); }
DI float sigm(float x) { float t; asm("tanh.approx.f32 %0, %1;" : "=f"(t) : "f"(0.5f * x)); return 0.5f + 0.5f * t; }
DI float silu(float x) { return x * sigm(x); }
DI uint32_t bf2(float a, float b) { const __nv_bfloat162 v = __floats2bfloat162_rn(a, b); return *reinterpret_cast<const uint32_t*>(&v); }
DI float rb(float x) { return f(__float2bfloat16(x)); }
DI uint4 ld16(const void* p) { uint4 v; asm volatile("ld.global.v4.b32 {%0, %1, %2, %3}, [%4];" : "=r"(v.x), "=r"(v.y), "=r"(v.z), "=r"(v.w) : "l"(p) : "memory"); return v; }
DI uint64_t desc(uint32_t s) { return desc_a(s); }  // [k step of 16 columns][row groups of 8][2][8 rows][8 values], for both operands
template <int N> DI void mma(uint32_t d, uint32_t a, uint32_t b, uint32_t acc, int issue) {
  constexpr uint32_t ID = (1u << 4) | (1u << 7) | (1u << 10) | ((uint32_t)(N / 8) << 17) | (8u << 24);
  asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n @q tcgen05.mma.cta_group::1.kind::f16 [%0], %1, %2, %3, p;\n}\n" ::"r"(d),
               "l"(desc(a)), "l"(desc(b)), "r"(ID), "r"(acc), "r"(issue) : "memory");
}
struct Ring { uint32_t i = 0, ph = 0, n = 0; DI void next(uint32_t size) { n++; if (++i == size) i = 0, ph ^= 1; } };

struct Args {
  const bf16 *h, *out, *shared, *sgate, *inj, *norm, *wd, *wu;
  bf16 *h2, *y, *inj2, *low;
  float *part, *ssq, *scale;
  int64_t sh, so, ss, sg, si;  // strides
  int M;
  float eps;
};

// ------------------------------------------------------------------------------------------------ A
constexpr int KA = 64, SA = H / 2 / KA, NA = 3;               // columns a stage, stages a half stream, ring
constexpr uint32_t AB = MT * KA * 2, WB1 = RK * KA * 2, WB = WB1 + 16 * KA * 2;
struct SmA {
  alignas(1024) uint8_t a[NA][AB];
  alignas(1024) uint8_t w[NA][WB];
  alignas(8) uint64_t af[NA], wf[NA], e[NA], df, de;
  uint32_t tmem;
};
__global__ void __launch_bounds__(704, 1) kern_a(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t raw[];
  SmA& sm = *reinterpret_cast<SmA*>(raw);
  const int th = threadIdx.x, lane = th & 31, warp = uni(th >> 5), M = a.M;
  const int items = (M + MT - 1) / MT * 8, step = gridDim.x;
  if (th == 0) {
#pragma unroll
    for (int i = 0; i < NA; i++) mbar_init(&sm.af[i], 256), mbar_init(&sm.wf[i], 1), mbar_init(&sm.e[i], 1);
    mbar_init(&sm.df, 1), mbar_init(&sm.de, 128);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  __syncthreads();
  cudaTriggerProgrammaticLaunchCompletion();
  if (warp == 4) {  // the weights
    const int issue = elect_lane();
    const uint64_t pol = uni(evict_normal());
    const uint32_t w0 = uni(sa(sm.w[0])), f0 = uni(sa(sm.wf)), e0 = uni(sa(sm.e));
    Ring r;
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step) {
      const uint64_t g = uni(reinterpret_cast<uint64_t>(a.wd) + (uint64_t)(u & 7) * SA * WB);
#pragma unroll 1
      for (int s = 0; s < SA; s++) {
        if (r.n >= NA) mbar_wait_at(e0 + r.i * 8, r.ph ^ 1);
        mbar_expect_if(f0 + r.i * 8, WB, issue);
        bulk_load_if(w0 + r.i * WB, g + (uint64_t)s * WB, WB, f0 + r.i * 8, pol, issue);
        r.next(NA);
      }
    }
  } else if (warp == 5) {  // the products
    bar_sync(3, 160);
    const int issue = elect_lane();
    const uint32_t tm = uni(sm.tmem), a0 = uni(sa(sm.a[0])), w0 = uni(sa(sm.w[0])), af = uni(sa(sm.af)), wf = uni(sa(sm.wf)), e0 = uni(sa(sm.e)), df = uni(sa(&sm.df)), de = uni(sa(&sm.de));
    Ring r;
    int it = 0;
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step, it++) {
      if (it) mbar_wait_at(de, (it - 1) & 1), tc_after();
#pragma unroll 1
      for (int s = 0; s < SA; s++) {
        mbar_wait_at(af + r.i * 8, r.ph), mbar_wait_at(wf + r.i * 8, r.ph);
        tc_after();
        const uint32_t x = a0 + r.i * AB, w = w0 + r.i * WB;
#pragma unroll
        for (int k = 0; k < KA / 16; k++) {
          mma<RK>(tm, x + k * 4096, w + k * 8192, s | k, issue);
          mma<16>(tm + RK, x + k * 4096, w + WB1 + k * 512, s | k, issue);
        }
        tc_commit_at(e0 + r.i * 8, issue);
        r.next(NA);
      }
      tc_commit_at(df, issue);
    }
  } else if (warp < 4) {  // the sums
    cudaGridDependencySynchronize();
    if (warp == 0) tc_alloc(&sm.tmem, 512);
    bar_sync(3, 160);
    int it = 0;
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step, it++) {
      const int m = (u >> 3) * MT + th;
      mbar_wait(&sm.df, it & 1);
      tc_after();
      float* p = a.part + ((size_t)m * 8 + (u & 7)) * ND;
#pragma unroll 1
      for (int c = 0; c < ND; c += 8) {
        float v[8];
        tc_ld8(sm.tmem + c + ((warp * 32) << 16), v);
        if (m < M) reinterpret_cast<float4*>(p + c)[0] = make_float4(v[0], v[1], v[2], v[3]), reinterpret_cast<float4*>(p + c)[1] = make_float4(v[4], v[5], v[6], v[7]);
      }
      tc_before();
      mbar_arrive(&sm.de);
    }
  } else {  // the new state: 16 tokens a warp, 8 columns of 4 of them a thread; two groups of 8 warps take the stages in turn
    cudaGridDependencySynchronize();
    const int pw = warp - 6, grp = pw >> 3, t0 = (pw & 7) * 16 + (lane >> 3), cg = lane & 7;
    Ring r;
#pragma unroll 1
    for (int i = 0; i < grp; i++) r.next(NA);
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step) {
      const int sp = u & 7, s = sp >> 1, mb = (u >> 3) * MT;
      float iv[4], sg[4], ss[4] = {};
#pragma unroll
      for (int q = 0; q < 4; q++) {
        const int m = min(mb + t0 + 4 * q, M - 1);
        iv[q] = a.inj ? 2.0f * sigm(f(a.inj[m * a.si + s]) * 0.25f) : 1.0f;
        sg[q] = a.shared ? sigm(f(a.sgate[m * a.sg])) : 0.0f;
      }
#pragma unroll 1
      for (int st = grp; st < SA; st += 2) {
        const int col = (sp & 1) * (H / 2) + st * KA + cg * 8;
        uint4 hv[4], ov[4], zv[4];
#pragma unroll
        for (int q = 0; q < 4; q++) {
          const int m = min(mb + t0 + 4 * q, M - 1);
          hv[q] = ld16(a.h + m * a.sh + s * H + col), ov[q] = ld16(a.out + m * a.so + col);
          if (a.shared) zv[q] = ld16(a.shared + m * a.ss + col);
        }
        const uint4 nv = ld16(a.norm + s * H + col);
        const bf16* nw = reinterpret_cast<const bf16*>(&nv);
        float n1[8];
#pragma unroll
        for (int i = 0; i < 8; i++) n1[i] = 1.0f + f(nw[i]);
        if (r.n >= NA) mbar_wait(&sm.e[r.i], r.ph ^ 1);
#pragma unroll
        for (int q = 0; q < 4; q++) {
          const int t = t0 + 4 * q, m = mb + t;
          const bf16 *hb = reinterpret_cast<const bf16*>(&hv[q]), *ob = reinterpret_cast<const bf16*>(&ov[q]), *zb = reinterpret_cast<const bf16*>(&zv[q]);
          float v[8];
#pragma unroll
          for (int i = 0; i < 8; i++) {
            float o = f(ob[i]);
            if (a.shared) o += sg[q] * f(zb[i]);
            v[i] = rb(f(hb[i]) + iv[q] * o);
            ss[q] += v[i] * v[i];
          }
          if (m < M) *reinterpret_cast<uint4*>(a.h2 + (size_t)m * D + s * H + col) = make_uint4(bf2(v[0], v[1]), bf2(v[2], v[3]), bf2(v[4], v[5]), bf2(v[6], v[7]));
          *reinterpret_cast<uint4*>(sm.a[r.i] + (cg >> 1) * 4096 + (t >> 3) * 256 + (cg & 1) * 128 + (t & 7) * 16) =
              make_uint4(bf2(v[0] * n1[0], v[1] * n1[1]), bf2(v[2] * n1[2], v[3] * n1[3]), bf2(v[4] * n1[4], v[5] * n1[5]), bf2(v[6] * n1[6], v[7] * n1[7]));
        }
        fence_async();
        mbar_arrive(&sm.af[r.i]);
        r.next(NA), r.next(NA);
      }
#pragma unroll
      for (int q = 0; q < 4; q++) {
#pragma unroll
        for (int d = 1; d < 8; d <<= 1) ss[q] += __shfl_xor_sync(~0u, ss[q], d);
        const int m = mb + t0 + 4 * q;
        if (cg == 0 && m < M) a.ssq[(size_t)m * 16 + sp * 2 + grp] = ss[q];
      }
    }
  }
  tc_before();
  __syncthreads();
  tc_after();
  if (warp == 0) tc_free(sm.tmem, 512);
}

// ------------------------------------------------------------------------------------------------ C: a warp a token
__global__ void kern_c(const __grid_constant__ Args a) {
  const int lane = threadIdx.x & 31, m = blockIdx.x * 8 + (threadIdx.x >> 5);
  cudaTriggerProgrammaticLaunchCompletion();
  if (m >= a.M) return;
  cudaGridDependencySynchronize();
  float r[4];
#pragma unroll
  for (int s = 0; s < 4; s++) {
    const float4 q = reinterpret_cast<const float4*>(a.ssq + (size_t)m * 16)[s];
    r[s] = rsqrtf(((q.x + q.y) + (q.z + q.w)) * (1.0f / H) + a.eps);
  }
  if (lane == 0) *reinterpret_cast<float4*>(a.scale + (size_t)m * 4) = make_float4(r[0], r[1], r[2], r[3]);
  const float* p = a.part + (size_t)m * 8 * ND;
#pragma unroll 1
  for (int pass = 0; pass < 2; pass++) {  // 256 low-rank columns, then (one lane) the injection logits
    if (pass && lane) break;
    const int c = pass ? RK : lane * 8;
    float4 x[8], z[8];
#pragma unroll
    for (int k = 0; k < 8; k++) x[k] = reinterpret_cast<const float4*>(p + k * ND + c)[0], z[k] = reinterpret_cast<const float4*>(p + k * ND + c)[1];
    float v[8] = {};
#pragma unroll
    for (int k = 0; k < 8; k++) {
      const float g = r[k >> 1];
      v[0] += x[k].x * g, v[1] += x[k].y * g, v[2] += x[k].z * g, v[3] += x[k].w * g, v[4] += z[k].x * g, v[5] += z[k].y * g, v[6] += z[k].z * g, v[7] += z[k].w * g;
    }
    if (pass) {
      *reinterpret_cast<uint2*>(a.inj2 + (size_t)m * 4) = make_uint2(bf2(v[0], v[1]), bf2(v[2], v[3]));
    } else {  // as B's operand: [tile][k step][row group][2][8 rows][8 values]
      const int t = m & (MT - 1);
#pragma unroll
      for (int i = 0; i < 8; i++) v[i] = silu(v[i] * 0.25f);
      *reinterpret_cast<uint4*>(reinterpret_cast<uint8_t*>(a.low) + (size_t)(m / MT) * MT * RK * 2 + (lane >> 1) * 4096 + (t >> 3) * 256 + (lane & 1) * 128 + (t & 7) * 16) =
          make_uint4(bf2(v[0], v[1]), bf2(v[2], v[3]), bf2(v[4], v[5]), bf2(v[6], v[7]));
    }
  }
}

// ------------------------------------------------------------------------------------------------ B: tiles of 128 tokens x 64 columns (of 4 streams)
constexpr int BC = 64, SB = RK / 64, NB = 3, CB = H / BC;
constexpr uint32_t LB = MT * 64 * 2, UB = 4 * BC * 64 * 2;
struct SmB {
  alignas(1024) uint8_t a[NB][LB];
  alignas(1024) uint8_t w[NB][UB];
  alignas(8) uint64_t af[NB], wf[NB], e[NB], df[2], de[2];
  uint32_t tmem;
};
__global__ void __launch_bounds__(608, 1) kern_b(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t raw[];
  SmB& sm = *reinterpret_cast<SmB*>(raw);
  const int th = threadIdx.x, lane = th & 31, warp = uni(th >> 5), M = a.M;
  const int items = (M + MT - 1) / MT * CB, step = gridDim.x;
  if (th == 0) {
#pragma unroll
    for (int i = 0; i < NB; i++) mbar_init(&sm.af[i], 1), mbar_init(&sm.wf[i], 1), mbar_init(&sm.e[i], 1);
#pragma unroll
    for (int i = 0; i < 2; i++) mbar_init(&sm.df[i], 1), mbar_init(&sm.de[i], 512);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  __syncthreads();
  cudaTriggerProgrammaticLaunchCompletion();
  if (warp < 2) {  // the weights (before the previous kernel's end) and the low-rank rows
    if (warp == 1) cudaGridDependencySynchronize();
    const int issue = elect_lane();
    const uint64_t pol = uni(evict_normal());
    const uint32_t w0 = uni(warp ? sa(sm.a[0]) : sa(sm.w[0])), f0 = uni(warp ? sa(sm.af) : sa(sm.wf)), e0 = uni(sa(sm.e)), B = warp ? LB : UB;
    Ring r;
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step) {
      const uint64_t g = uni(warp ? reinterpret_cast<uint64_t>(a.low) + (uint64_t)(u / CB) * SB * LB : reinterpret_cast<uint64_t>(a.wu) + (uint64_t)(u % CB) * SB * UB);
#pragma unroll 1
      for (int s = 0; s < SB; s++) {
        if (r.n >= NB) mbar_wait_at(e0 + r.i * 8, r.ph ^ 1);
        mbar_expect_if(f0 + r.i * 8, B, issue);
        bulk_load_if(w0 + r.i * B, g + (uint64_t)s * B, B, f0 + r.i * 8, pol, issue);
        r.next(NB);
      }
    }
  } else if (warp == 2) {
    bar_sync(3, 32 + 512);
    const int issue = elect_lane();
    const uint32_t tm = uni(sm.tmem), a0 = uni(sa(sm.a[0])), w0 = uni(sa(sm.w[0])), af = uni(sa(sm.af)), wf = uni(sa(sm.wf)), e0 = uni(sa(sm.e)), df = uni(sa(sm.df)), de = uni(sa(sm.de));
    Ring r, d;
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step) {
      if (d.n >= 2) mbar_wait_at(de + d.i * 8, d.ph ^ 1), tc_after();
#pragma unroll 1
      for (int s = 0; s < SB; s++) {
        mbar_wait_at(af + r.i * 8, r.ph), mbar_wait_at(wf + r.i * 8, r.ph);
        tc_after();
#pragma unroll
        for (int k = 0; k < 4; k++) mma<256>(tm + d.i * 256, a0 + r.i * LB + k * 4096, w0 + r.i * UB + k * 8192, s | k, issue);
        tc_commit_at(e0 + r.i * 8, issue);
        r.next(NB);
      }
      tc_commit_at(df + d.i * 8, issue);
      d.next(2);
    }
  } else {  // a token's 16 columns a thread
    const int ew = warp - 3, qd = ew & 3, j0 = (ew >> 2) * 16;
    cudaGridDependencySynchronize();
    if (ew == 0) tc_alloc(&sm.tmem, 512);
    bar_sync(3, 32 + 512);
    Ring d;
#pragma unroll 1
    for (int u = blockIdx.x; u < items; u += step) {
      const int m = u / CB * MT + qd * 32 + lane, mm = min(m, M - 1), col = (u % CB) * BC + j0;
      uint4 x[4][2], n[4][2];
#pragma unroll
      for (int s = 0; s < 4; s++)
#pragma unroll
        for (int i = 0; i < 2; i++) x[s][i] = ld16(a.h2 + (size_t)mm * D + s * H + col + 8 * i), n[s][i] = ld16(a.norm + s * H + col + 8 * i);
      const uint4 ru = ld16(a.scale + (size_t)mm * 4);
      const float r[4] = {__uint_as_float(ru.x), __uint_as_float(ru.y), __uint_as_float(ru.z), __uint_as_float(ru.w)};
      mbar_wait(&sm.df[d.i], d.ph);
      tc_after();
      float y[16] = {};
#pragma unroll
      for (int s = 0; s < 4; s++)
#pragma unroll
        for (int i = 0; i < 2; i++) {
          float v[8];
          tc_ld8(sm.tmem + d.i * 256 + s * BC + j0 + 8 * i + ((qd * 32) << 16), v);
          const bf16 *xb = reinterpret_cast<const bf16*>(&x[s][i]), *nb = reinterpret_cast<const bf16*>(&n[s][i]);
#pragma unroll
          for (int q = 0; q < 8; q++) {
            const float z = f(xb[q]) * r[s];
            y[8 * i + q] += sigm(v[q]) * (z + z * f(nb[q]));
          }
        }
      tc_before();
      mbar_arrive(&sm.de[d.i]);
      d.next(2);
      if (m < M)
#pragma unroll
        for (int i = 0; i < 2; i++)
          *reinterpret_cast<uint4*>(a.y + (size_t)m * H + col + 8 * i) = make_uint4(bf2(y[8 * i] * 0.25f, y[8 * i + 1] * 0.25f), bf2(y[8 * i + 2] * 0.25f, y[8 * i + 3] * 0.25f),
                                                                                  bf2(y[8 * i + 4] * 0.25f, y[8 * i + 5] * 0.25f), bf2(y[8 * i + 6] * 0.25f, y[8 * i + 7] * 0.25f));
    }
  }
  tc_before();
  __syncthreads();
  tc_after();
  if (warp == 3) tc_free(sm.tmem, 512);
}

template <class K> int go(K* k, cudaStream_t stream, const Args& a, int grid, int block, size_t smem) {
  if (smem) { const cudaError_t e = cudaFuncSetAttribute(k, cudaFuncAttributeMaxDynamicSharedMemorySize, smem); if (e != cudaSuccess) return (int)e; }
  cudaLaunchAttribute at[1];
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization;
  at[0].val.programmaticStreamSerializationAllowed = 1;
  cudaLaunchConfig_t c{};
  c.gridDim = dim3(grid), c.blockDim = dim3(block), c.dynamicSmemBytes = smem, c.stream = stream, c.attrs = at, c.numAttrs = 1;
  return (int)cudaLaunchKernelEx(&c, k, a);
}
}  // namespace
extern "C" int hcp_run(void* stream, const void* args, int which) {  // which: bits A, C, B
  const Args& a = *reinterpret_cast<const Args*>(args);
  const int tiles = (a.M + MT - 1) / MT;
  int e = 0;
  if (which & 1) e = go(kern_a, (cudaStream_t)stream, a, min(NC, tiles * 8), 704, sizeof(SmA));
  if (!e && which & 2) e = go(kern_c, (cudaStream_t)stream, a, (a.M + 7) / 8, 256, 0);
  if (!e && which & 4) e = go(kern_b, (cudaStream_t)stream, a, min(NC, tiles * CB), 608, sizeof(SmB));
  return e;
}
extern "C" int hcp_sizes(int* o) { o[0] = sizeof(Args), o[1] = sizeof(SmA), o[2] = sizeof(SmB); return 0; }
