// A W4A16 NVFP4 linear for 1 to 16 rows: y[T][M] = x[T][K] W^T, x and y bf16, W NVFP4 as packed stages [M / 128][K / 256][SA] (glk.py's
// pack_w) with a global scale per output row. CTAs 0 .. nq - 1 quantize: each 256-wide slice of each row of x as 4 NVFP4 pieces (B columns
// p * 16 + t; glk's pieces) on a scale of the slice's largest value (piece p: 8^-p of it), stored after the slice's B, then a counter. The
// rest stream, as glk's streaming SMs: warp 0 the weights (from the start), 1 the operand (once every slice is in), 2 the tensor cores, a
// product per unit (128 rows x a slice), 4-7 the epilogue: a unit's pieces summed on its slice's scales, a CTA's part of a tile to
// self-validating sums. The CTA that holds a tile's first unit (whose part of the tile is its last; the tile's other parts come first in
// later CTAs) adds the other parts to its own and writes the tile's bf16 outputs, zeroing the sums.
#include "dev.cuh"
using namespace q4;
typedef unsigned long long u64;

namespace {
// the weights' ring (NS stages of SA), then the operand's (NB slots of BS: a slice of B, then its 64 pieces' scales)
constexpr int NS = 10, INFL = 4, NB = 4, SA = 16384 + 2048, B64 = 8 * 1024 + 2048, BS = B64 + 64, NT = 256;
constexpr int SMEM = NS * SA + NB * BS;
constexpr uint32_t IDESC64 = (1u << 7) | (1u << 10) | ((uint32_t)(64 >> 3) << 17) | (8u << 24);
constexpr int NACC = 4, TMC = 512;  // product buffers (64 tensor memory columns each), then the block scales at NACC * 64
constexpr int CS = 32;  // (u32) the counters' stride
enum : int { C_X, C_DONE, NCNT };
static_assert(SMEM <= 227 * 1024 - 1024, "shared memory");

struct Args {
  const uint8_t* w;  // [M / 128][K / 256][SA]
  const float* ws;   // [M] the rows' global scales
  const bf16* x;     // [T][ldx]
  bf16* y;           // [T][ldy]
  uint8_t* b;        // [K / 256][BS] the operand: a slice's B, then its pieces' scales (64 floats)
  u64* sums;         // [16][M] zero between uses
  uint32_t* cnt;     // [NCNT * CS] zero between launches
  int M, K, T, ldx, ldy, nq;
  u64* prof;  // (or null) per CTA 8 globaltimer stamps
};
DI void stamp(const Args& a, int k) {
  if (a.prof) {
    u64 t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    a.prof[blockIdx.x * 8 + k] = t;
  }
}
struct Ring {
  uint32_t n = 0, i = 0, ph = 0;
  DI void next() { n++; if (++i == NS) i = 0, ph ^= 1; }
};
struct Sm {
  alignas(8) uint64_t fa[NS], empty[NS], fb[NB], eb[NB], af[NACC], ae[NACC];
  uint32_t tmem;
};
DI uint32_t ld_acq(const uint32_t* p) {
  uint32_t v;
  asm volatile("ld.acquire.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI void wait_ge(const uint32_t* p, uint32_t v) {
  while ((int)(ld_acq(p) - v) < 0) __nanosleep(20);
}
DI void fence_pa() { asm volatile("fence.proxy.async.global;" ::: "memory"); }
DI void signal(uint32_t* p, uint32_t v) { asm volatile("red.release.gpu.global.add.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory"); }
DI void pdl_wait() { asm volatile("griddepcontrol.wait;" ::: "memory"); }
DI u64 fix28(float v) {  // round(v 2^28) as a 64-bit integer (32-bit conversions: the 64-bit ones are slow)
  const float a = fabsf(v) * 268435456.0f;
  const uint32_t hi = __float2uint_rz(a * 2.3283064365386963e-10f);
  const uint32_t lo = __float2uint_rn(a - (float)hi * 4294967296.0f);
  const u64 m = ((u64)hi << 32) + lo;
  return v < 0.0f ? (u64)0 - m : m;
}
DI void sum_add(u64* p, float v) { asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p), "l"((fix28(v) << 8) + 1ull) : "memory"); }
DI float sum_val(u64 v) {
  const uint32_t l = (uint32_t)v, h = (uint32_t)(v >> 32);
  float fh, fl;
  asm("cvt.rn.f32.s32 %0, %1;" : "=f"(fh) : "r"((int)h >> 8));
  asm("cvt.rn.f32.u32 %0, %1;" : "=f"(fl) : "r"(__funnelshift_r(l, h, 8)));
  return __fmaf_rn(fh, 4294967296.0f, fl) * (1.0f / 268435456.0f);
}
DI u64 ldcg64(const u64* p) {
  u64 v;
  asm volatile("ld.global.cg.u64 %0, [%1];" : "=l"(v) : "l"(p) : "memory");
  return v;
}
DI float rcpa(float x) { float r; asm("rcp.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float e4m3f(uint32_t c) { const uint8_t b = (uint8_t)c; return float(*reinterpret_cast<const __nv_fp8_e4m3*>(&b)); }
DI float2 e2m1x2f(uint32_t byte) {  // (low nibble, high nibble)
  uint32_t h;
  asm("{\n .reg .b8 b;\n cvt.u8.u32 b, %1;\n cvt.rn.f16x2.e2m1x2 %0, b;\n}" : "=r"(h) : "r"(byte));
  return __half22float2(*reinterpret_cast<const __half2*>(&h));
}
DI void bput(uint8_t* st, int n, int bl, uint32_t w0, uint32_t w1, uint32_t c8) {  // (glk's, 64 columns)
  *reinterpret_cast<uint2*>(st + (n >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (n & 7) * 16 + (bl & 1) * 8) = make_uint2(w0, w1);
  st[64 * 128 + (bl >> 2) * 512 + (n & 31) * 16 + (n >> 5) * 4 + (bl & 3)] = (uint8_t)c8;
}
DI void ld16(const bf16* p, float (&x)[16]) {
  const uint4 u = *reinterpret_cast<const uint4*>(p), v = *reinterpret_cast<const uint4*>(p + 8);
  const __nv_bfloat162* a = reinterpret_cast<const __nv_bfloat162*>(&u);
  const __nv_bfloat162* b = reinterpret_cast<const __nv_bfloat162*>(&v);
#pragma unroll
  for (int k = 0; k < 4; k++) {
    const float2 f0 = __bfloat1622float2(a[k]), f1 = __bfloat1622float2(b[k]);
    x[2 * k] = f0.x, x[2 * k + 1] = f0.y, x[8 + 2 * k] = f1.x, x[9 + 2 * k] = f1.y;
  }
}
// ---- quantizer CTA c: slices c, c + nq, ... of the rows, a 16-block per thread (row th / 16), as 4 pieces (glk's pieces: a scale from the
// slice's largest value in the row, each piece 8 x finer); rows T .. 15 as zeros
DI void quantize(const Args& a, int c) {
  const int KS = a.K / 256, th = threadIdx.x, t = th >> 4, bl = th & 15;
  const bool live = t < a.T;
#pragma unroll 1
  for (int s = c; s < KS; s += a.nq) {
    float x[16];
    if (live) ld16(a.x + (size_t)t * a.ldx + s * 256 + bl * 16, x);
    else
#pragma unroll
      for (int k = 0; k < 16; k++) x[k] = 0.0f;
    if (s == c && th == 0 && x[0] != 12345.0f) stamp(a, 3);
    float am = 0.0f;
#pragma unroll
    for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
#pragma unroll
    for (int o = 1; o < 16; o <<= 1) am = fmaxf(am, __shfl_xor_sync(0xffffffffu, am, o));
    const float gs0 = am > 0.0f ? 64.0f * 6.0f / am : 1.0f;
    if (bl == 0) reinterpret_cast<float*>(a.b + (size_t)s * BS + B64)[t] = 1.0f / gs0;  // (piece p: 8^-p of it)
    float gs = gs0, pg = 1.0f / gs0;
#pragma unroll
    for (int p = 0; p < 4; p++, gs *= 8.0f, pg *= 0.125f) {
      float bm = 0.0f;
#pragma unroll
      for (int k = 0; k < 16; k++) bm = fmaxf(bm, fabsf(x[k]));
      const float sv = bm * gs * (1.0f / 6.0f);
      uint32_t c8 = f8code(sv);
      float sc = e4m3f(c8);
      if (sc < sv && c8 < 0x7Eu) c8++, sc = e4m3f(c8);  // rounded up: no code saturates
      const float inv = sc > 0.0f ? gs * rcpa(sc) : 0.0f, back = sc * pg;
      uint32_t w0 = 0, w1 = 0;
#pragma unroll
      for (int k = 0; k < 4; k++) {
        const uint32_t c0 = fp4x2(x[2 * k] * inv, x[2 * k + 1] * inv), c1 = fp4x2(x[8 + 2 * k] * inv, x[9 + 2 * k] * inv);
        w0 |= c0 << (8 * k), w1 |= c1 << (8 * k);
        if (p < 3) {
          const float2 u = e2m1x2f(c0), v = e2m1x2f(c1);
          x[2 * k] = __fmaf_rn(-u.x, back, x[2 * k]), x[2 * k + 1] = __fmaf_rn(-u.y, back, x[2 * k + 1]);
          x[8 + 2 * k] = __fmaf_rn(-v.x, back, x[8 + 2 * k]), x[9 + 2 * k] = __fmaf_rn(-v.y, back, x[9 + 2 * k]);
        }
      }
      bput(a.b + (size_t)s * BS, p * 16 + t, bl, w0, w1, c8);

    }
  }
  if (th == 0) stamp(a, 4);
  fence_pa();
  __syncthreads();
  if (th == 0) stamp(a, 5), signal(a.cnt + CS * C_X, 1);
}
DI int cta_of(int u, int U, int nc) { return ((u + 1) * nc + U - 1) / U - 1; }
DI uint32_t parts(int tile, int KS, int U, int nc) { return cta_of((tile + 1) * KS - 1, U, nc) - cta_of(tile * KS, U, nc) + 1; }
DI void tc_ld32(uint32_t t, float (&v)[32], int o) {
  uint32_t* r = reinterpret_cast<uint32_t*>(v + o);
  asm volatile("tcgen05.ld.sync.aligned.32x32b.x16.b32 {%0, %1, %2, %3, %4, %5, %6, %7, %8, %9, %10, %11, %12, %13, %14, %15}, [%16];"
               : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]), "=r"(r[4]), "=r"(r[5]), "=r"(r[6]), "=r"(r[7]), "=r"(r[8]), "=r"(r[9]), "=r"(r[10]),
                 "=r"(r[11]), "=r"(r[12]), "=r"(r[13]), "=r"(r[14]), "=r"(r[15])
               : "r"(t)
               : "memory");
}

__global__ void __launch_bounds__(NT, 1) gln(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ Sm sm;
  const int th = threadIdx.x, lane = th & 31, warp = uni(th >> 5);
  asm volatile("griddepcontrol.launch_dependents;" ::: "memory");
  if (th == 0) stamp(a, 0);
  if (blockIdx.x < a.nq) {
    pdl_wait();
    if (th == 0) stamp(a, 1);
    quantize(a, blockIdx.x);
    if (th == 0) stamp(a, 2);
  } else {
    const int c = blockIdx.x - a.nq, nc = gridDim.x - a.nq, KS = a.K / 256, U = a.M / 128 * KS;
    const int u0 = (int)((long long)U * c / nc), u1 = (int)((long long)U * (c + 1) / nc);
    uint8_t* bring = ring + NS * SA;
    if (th == 0) {
      for (int i = 0; i < NS; i++) mbar_init(&sm.fa[i], 1), mbar_init(&sm.empty[i], 1);
      for (int i = 0; i < NB; i++) mbar_init(&sm.fb[i], 1), mbar_init(&sm.eb[i], 4);  // (an arrival per epilogue warp)
      for (int i = 0; i < NACC; i++) mbar_init(&sm.af[i], 1), mbar_init(&sm.ae[i], 4);
      asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
    }
    if (warp == 2) tc_alloc(&sm.tmem, TMC);
    tc_before();
    __syncthreads();
    tc_after();
    const uint32_t tm = sm.tmem;
    if (warp != 0) pdl_wait();
    if (warp == 0) {  // ---- weights
      const int issue = lane == 0;
      const uint64_t once = evict_first();
      Ring r;
#pragma unroll 1
      for (int u = u0; u < u1; u++, r.next()) {
        if (r.n >= NS) mbar_wait(&sm.empty[r.i], r.ph ^ 1);
        if (r.n >= INFL) {
          const uint32_t m = r.n - INFL;
          mbar_wait(&sm.fa[m % NS], (m / NS) & 1);
        }
        mbar_expect_if(sa(&sm.fa[r.i]), SA, issue);
        bulk_load_if(sa(ring + r.i * SA), (uint64_t)(a.w + (size_t)u * SA), SA, sa(&sm.fa[r.i]), once, issue);
      }
    } else if (warp == 1) {  // ---- the operand, once every slice is in (a slot is free once the epilogue has its scales)
      const int issue = lane == 0;
      const uint64_t keep = evict_normal();
      if (lane == 0) wait_ge(a.cnt + CS * C_X, a.nq), fence_pa(), stamp(a, 3);
      __syncwarp();
#pragma unroll 1
      for (int u = u0; u < u1; u++) {
        const uint32_t n = u - u0, i = n % NB;
        if (n >= NB) mbar_wait(&sm.eb[i], (n / NB - 1) & 1);
        mbar_expect_if(sa(&sm.fb[i]), BS, issue);
        bulk_load_if(sa(bring + i * BS), (uint64_t)(a.b + (size_t)(u % KS) * BS), BS, sa(&sm.fb[i]), keep, issue);
      }
    } else if (warp == 2) {  // ---- tensor cores, a product per unit
      const int issue = elect_lane();
      const uint32_t sfa = tm + NACC * 64, sfb = sfa + 32;
      Ring r;
#pragma unroll 1
      for (int u = u0; u < u1; u++, r.next()) {
        const uint32_t n = u - u0, j = n % NACC;
        if (n >= NACC) mbar_wait(&sm.ae[j], (n / NACC - 1) & 1), tc_after();
        mbar_wait(&sm.fa[r.i], r.ph);
        mbar_wait(&sm.fb[n % NB], (n / NB) & 1);
        tc_after();
        const uint32_t a0 = sa(ring + r.i * SA), b0 = sa(bring + (n % NB) * BS), sb0 = b0 + 8 * 1024, acc = tm + j * 64;
#pragma unroll
        for (int q = 0; q < 4; q++) tc_cp_sf(sfa + 4 * q, a0 + 16384 + 512 * q, issue), tc_cp_sf(sfb + 4 * q, sb0 + 512 * q, issue);

#pragma unroll
        for (int q = 0; q < 4; q++)
          asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n"
                       " @q tcgen05.mma.cta_group::1.kind::mxf4nvf4.block_scale.block16 [%0], %1, %2, %3, [%6], [%7], p;\n}\n"
                       ::"r"(acc), "l"(desc_a(a0 + q * A_STEP)), "l"(desc_b(b0 + q * B_STEP)), "r"(IDESC64), "r"(q ? 1 : 0), "r"(issue),
                       "r"(sfa + 4 * q), "r"(sfb + 4 * q) : "memory");
        tc_commit_if(&sm.empty[r.i], issue);
        tc_commit_if(&sm.af[j], issue);
      }
      if (lane == 0) stamp(a, 4);
    } else if (warp >= 4) {  // ---- epilogue (tensor memory lane quadrant warp % 4)
      const int qd = warp & 3, row = qd * 32 + lane, T = a.T, et = th - 128;
      float v[16];
#pragma unroll
      for (int t = 0; t < 16; t++) v[t] = 0.0f;
#pragma unroll 1
      for (int u = u0; u < u1; u++) {
        const uint32_t n = u - u0, j = n % NACC;
        const int tile = u / KS, s = u - tile * KS;
        mbar_wait(&sm.af[j], (n / NACC) & 1);
        tc_after();
        float w[64];
        const uint32_t ta = tm + ((uint32_t)(qd * 32) << 16) + j * 64;
        tc_ld32(ta, *reinterpret_cast<float(*)[32]>(w), 0), tc_ld32(ta + 16, *reinterpret_cast<float(*)[32]>(w), 16);
        tc_ld32(ta + 32, *reinterpret_cast<float(*)[32]>(w + 32), 0), tc_ld32(ta + 48, *reinterpret_cast<float(*)[32]>(w + 32), 16);
        asm volatile("tcgen05.wait::ld.sync.aligned;" ::: "memory");
        tc_before();
        if (lane == 0) mbar_arrive(&sm.ae[j]);
        const float4* ps = reinterpret_cast<const float4*>(bring + (n % NB) * BS + B64);
        float pa[16];
#pragma unroll
        for (int k = 0; k < 4; k++)
          *reinterpret_cast<float4*>(pa + 4 * k) = ps[k];
#pragma unroll
        for (int t = 0; t < 16; t++)
          v[t] = __fmaf_rn(__fmaf_rn(w[48 + t], 0.001953125f, __fmaf_rn(w[32 + t], 0.015625f, __fmaf_rn(w[16 + t], 0.125f, w[t]))), pa[t], v[t]);
        __syncwarp();
        if (lane == 0) mbar_arrive(&sm.eb[n % NB]);
        if (s != KS - 1 && u != u1 - 1) continue;
        // the end of the CTA's part of the tile
        const float ws = __ldg(a.ws + tile * 128 + row);
        u64* y = a.sums + tile * 128 + row;
        bf16* yo = a.y + tile * 128 + row;
        if (u - s < u0) {  // a later part of the tile
#pragma unroll
          for (int t = 0; t < 16; t++)
            if (t < T) sum_add(y + (size_t)t * a.M, v[t] * ws);
        } else {  // the CTA holds the tile's first unit (its part comes last): the outputs, once the other parts are in
          const uint32_t np = parts(tile, KS, U, nc) - 1;
          if (np) {
            u64 sv[16];
            for (;;) {
              uint32_t bad = 0;
#pragma unroll
              for (int t = 0; t < 16; t++)
                if (t < T) sv[t] = ldcg64(y + (size_t)t * a.M), bad |= ((uint32_t)sv[t] ^ np) & 255u;
              if (!bad) break;
              __nanosleep(32);
            }
#pragma unroll
            for (int t = 0; t < 16; t++)
              if (t < T) v[t] = __fmaf_rn(v[t], ws, sum_val(sv[t])), __stcg(y + (size_t)t * a.M, 0ull);
          } else
#pragma unroll
            for (int t = 0; t < 16; t++) v[t] *= ws;
#pragma unroll
          for (int t = 0; t < 16; t++)
            if (t < T) yo[(size_t)t * a.ldy] = __float2bfloat16(v[t]);
        }
#pragma unroll
        for (int t = 0; t < 16; t++) v[t] = 0.0f;
        if (th == 128) stamp(a, 5);
      }
    }
    tc_before();
    __syncthreads();
    tc_after();
    if (th == 0) stamp(a, 6);
    if (warp == 2) tc_free(tm, TMC);
  }
  if (th == 0 && atomicAdd(a.cnt + CS * C_DONE, 1u) == gridDim.x - 1)
    for (int i = 0; i < NCNT; i++) a.cnt[CS * i] = 0;
}
}  // namespace

extern "C" int gln_sizes(int* o) {  // counters (u32), bytes of the operand per 256 of K
  o[0] = NCNT * CS, o[1] = BS, o[2] = 0;
  return 0;
}
// nq CTAs quantize (at most K / 256), the other ctas - nq stream
extern "C" int gln_run(const void* w, const float* ws, const void* x, void* y, void* b, void* sums, uint32_t* cnt, int M, int K, int T,
                       int ldx, int ldy, int nq, int ctas, void* stream, void* prof) {
  static const cudaError_t set = cudaFuncSetAttribute(gln, cudaFuncAttributeMaxDynamicSharedMemorySize, SMEM);
  if (set) return (int)set;
  if (M % 128 || K % 256 || T < 1 || T > 16 || nq < 1 || nq > K / 256 || ctas <= nq) return -1;
  Args a{(const uint8_t*)w, ws, (const bf16*)x, (bf16*)y, (uint8_t*)b, (u64*)sums, cnt, M, K, T, ldx, ldy, nq, (u64*)prof};
  cudaLaunchConfig_t cfg = {};
  cfg.gridDim = dim3(ctas), cfg.blockDim = dim3(NT), cfg.dynamicSmemBytes = SMEM, cfg.stream = (cudaStream_t)stream;
  cudaLaunchAttribute at[1];
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization, at[0].val.programmaticStreamSerializationAllowed = 1;
#ifdef GLN_NOPDL
  cfg.attrs = at, cfg.numAttrs = 0;
#else
  cfg.attrs = at, cfg.numAttrs = 1;
#endif
  return (int)cudaLaunchKernelEx(&cfg, gln, a);
}

// ------------------------------------------------------------------------------------------------ top-k of rows (the drafter's candidates)
// Each row's top k <= 32 of V bf16 values, sorted (larger value first, then smaller index): CTAs (chunk, row); a warp keeps its part's best 32
// as a list over its lanes (bitonic merges of 32-wide batches that beat the list's k-th); the last CTA of a row merges the warps' lists.
namespace {
namespace tk {
constexpr int NW = 8, NCH = 32;  // warps per CTA, CTAs per row (a lane per CTA's warp in the merge)
DI bool better(float av, int ai, float bv, int bi) { return av > bv || (av == bv && ai < bi); }
DI void cx(float& v, int& i, int m, bool keep_better) {  // compare-exchange with lane ^ m
  const float pv = __shfl_xor_sync(~0u, v, m);
  const int pi = __shfl_xor_sync(~0u, i, m);
  if (better(pv, pi, v, i) == keep_better) v = pv, i = pi;
}
DI void sort32(float& v, int& i, int lane) {  // descending over the lanes
#pragma unroll
  for (int size = 2; size <= 32; size <<= 1)
#pragma unroll
    for (int st = size >> 1; st > 0; st >>= 1) cx(v, i, st, ((lane & st) == 0) == ((lane & size) == 0 || size == 32));
}
DI void merge32(float& lv, int& li, float v, int i, int lane) {  // the list (sorted) and a batch (sorted) -> the best 32, sorted
  const float bv = __shfl_sync(~0u, v, 31 - lane);
  const int bi = __shfl_sync(~0u, i, 31 - lane);
  if (better(bv, bi, lv, li)) lv = bv, li = bi;
#pragma unroll
  for (int st = 16; st > 0; st >>= 1) cx(lv, li, st, (lane & st) == 0);
}
struct Top {  // a warp's best 32 (sorted over the lanes), its k-th (the bar), the staged entries that beat the bar (shared, n of 32)
  float lv = -INFINITY, tv = -INFINITY;
  int li = INT_MAX, ti = INT_MAX, n = 0;
  float* sv;
  int* si;
  DI void flush(int k, int lane);
  DI void push(float v, int i, int k, int lane) {  // a lane's entry each
    bool q = better(v, i, tv, ti);
    uint32_t m = __ballot_sync(~0u, q);
    if (!m) return;
    if (n + __popc(m) > 32) {
      flush(k, lane);
      q = better(v, i, tv, ti), m = __ballot_sync(~0u, q);
      if (!m) return;
    }
    if (q) {
      const int pos = n + __popc(m & ((1u << lane) - 1));
      sv[pos] = v, si[pos] = i;
    }
    n += __popc(m);
  }
};
__device__ __noinline__ float2 flushed(float lv, int li, int n, const float* sv, const int* si, int lane) {  // (one copy of the sort)
  __syncwarp();
  float v = lane < n ? sv[lane] : -INFINITY;
  int i = lane < n ? si[lane] : INT_MAX;
  __syncwarp();
  sort32(v, i, lane);
  merge32(lv, li, v, i, lane);
  return make_float2(lv, __int_as_float(li));
}
DI void Top::flush(int k, int lane) {
  if (!n) return;
  const float2 r = flushed(lv, li, n, sv, si, lane);
  lv = r.x, li = __float_as_int(r.y);
  tv = __shfl_sync(~0u, lv, k - 1), ti = __shfl_sync(~0u, li, k - 1), n = 0;
}
template <int N, class F>
DI void stage_all(Top& t, const float (&f)[N], F idx, int k, int lane) {  // the entries (f[q], idx(q)) of every lane
  uint32_t qm = 0;
#pragma unroll
  for (int q = 0; q < N; q++)
    if (better(f[q], idx(q), t.tv, t.ti)) qm |= 1u << q;
  const int c = __popc(qm);
  int off = c;
#pragma unroll
  for (int d = 1; d < 32; d <<= 1) {
    const int y = __shfl_up_sync(~0u, off, d);
    if (lane >= d) off += y;
  }
  const int total = __shfl_sync(~0u, off, 31);
  if (!total) return;
  if (t.n + total <= 32) {
    int pos = t.n + off - c;
#pragma unroll
    for (int q = 0; q < N; q++)
      if (qm >> q & 1) t.sv[pos] = f[q], t.si[pos] = idx(q), pos++;
    t.n += total;
    return;
  }
#pragma unroll 1
  for (int q = 0; q < N; q++) {  // (many beat the bar: ties, few values)
    float v = -INFINITY;
    int i = INT_MAX;
#pragma unroll
    for (int j = 0; j < N; j++)
      if (j == q) v = f[j], i = idx(j);
    t.push(v, i, k, lane);
  }
}
DI void seed(Top& t, float v, int i, int k, int lane) {  // the list: the lanes' (v, i) (each lane's best), sorted; the bar its k-th
  sort32(v, i, lane);
  t.lv = v, t.li = i, t.tv = __shfl_sync(~0u, v, k - 1), t.ti = __shfl_sync(~0u, i, k - 1);
}
__global__ void __launch_bounds__(NW * 32) topk(const bf16* __restrict__ x, int V, int ld, int k, bf16* vo, int64_t* io, float2* cand,
                                                uint32_t* cnt) {
  constexpr int NL = 4;  // loads of 8 a lane: a warp's part is NL x 256
  const int r = blockIdx.y, ch = blockIdx.x, lane = threadIdx.x & 31, w = threadIdx.x >> 5;
  __shared__ float ssv[NW][32];
  __shared__ int ssi[NW][32];
  __shared__ uint32_t last;
  __shared__ float2 sl[NW][32];
  const bf16* xr = x + (size_t)r * ld;
  float2* cr = cand + (size_t)r * NCH * NW * 32;
  Top tp;
  tp.sv = ssv[w], tp.si = ssi[w];
  for (int b = (ch * NW + w) * NL * 256; b < V; b += NCH * NW * NL * 256) {  // (one round for V <= NCH NW NL 256)
    float f[NL * 8];
#pragma unroll
    for (int j = 0; j < NL; j++) {
      const int e = b + j * 256 + lane * 8;
      const uint4 u = e + 8 <= V ? __ldcs(reinterpret_cast<const uint4*>(xr + e)) : make_uint4(0xFF80FF80u, 0xFF80FF80u, 0xFF80FF80u, 0xFF80FF80u);
      const __nv_bfloat162* h = reinterpret_cast<const __nv_bfloat162*>(&u);
#pragma unroll
      for (int q = 0; q < 4; q++) {
        const float2 t = __bfloat1622float2(h[q]);
        f[j * 8 + 2 * q] = t.x, f[j * 8 + 2 * q + 1] = t.y;
      }
    }
    float m = f[0];
    int jm = 0;
#pragma unroll
    for (int q = 1; q < NL * 8; q++)
      if (f[q] > m) m = f[q], jm = q;  // (ties: the first, the smaller index)
    const auto idx = [&](int q) { const int e = b + (q >> 3) * 256 + lane * 8 + (q & 7); return e < V ? e : INT_MAX; };
    if (b == (ch * NW + w) * NL * 256) seed(tp, m, idx(jm), k, lane);
    else tp.push(m, idx(jm), k, lane);
    f[jm] = -INFINITY;  // (it is in)
    stage_all(tp, f, [&](int q) { return f[q] == -INFINITY ? INT_MAX : idx(q); }, k, lane);
    tp.flush(k, lane);
  }
  tp.flush(k, lane);
  cr[(ch * NW + w) * 32 + lane] = make_float2(tp.lv, __int_as_float(tp.li));
  __syncthreads();
  if (threadIdx.x == 0) {
    __threadfence();
    last = atomicAdd(cnt + r, 1u) == NCH - 1;
  }
  __syncthreads();
  if (!last) return;
  __threadfence();
  static_assert(NCH * NW == 32 * NW, "a list a lane");
  {  // warp w: lists w + NW j, list j on lane j (its first k, sorted: the first seeds)
    float2 p[32];
#pragma unroll
    for (int q = 0; q < 32; q++) p[q] = q < k ? __ldcg(cr + (w + NW * lane) * 32 + q) : make_float2(-INFINITY, __int_as_float(INT_MAX));
    Top t2;
    t2.sv = ssv[w], t2.si = ssi[w];
    seed(t2, p[0].x, __float_as_int(p[0].y), k, lane);
    float pv[31];
    int pi[31];
#pragma unroll
    for (int q = 0; q < 31; q++) pv[q] = p[q + 1].x, pi[q] = __float_as_int(p[q + 1].y);
    stage_all(t2, pv, [&](int q) { return pi[q]; }, k, lane);
    t2.flush(k, lane);
    sl[w][lane] = make_float2(t2.lv, __int_as_float(t2.li));
  }
  __syncthreads();
  if (w == 0) {  // the warps' lists (sorted, entries k .. 31 out): merged in turn
    Top t3;
    const auto at = [&](int c) { const float2 p = lane < k ? sl[c][lane] : make_float2(-INFINITY, __int_as_float(INT_MAX)); return p; };
    float2 p = at(0);
    t3.lv = p.x, t3.li = __float_as_int(p.y);
#pragma unroll 1
    for (int c = 1; c < NW; c++) p = at(c), merge32(t3.lv, t3.li, p.x, __float_as_int(p.y), lane);
    if (lane < k) vo[(size_t)r * k + lane] = __float2bfloat16(t3.lv), io[(size_t)r * k + lane] = t3.li;
    if (lane == 0) cnt[r] = 0;
  }
}
}  // namespace tk
}  // namespace

extern "C" int gln_topk_sizes(int* o) {  // scratch: float2 candidates per row, counters (u32) per row
  o[0] = tk::NCH * tk::NW * 32;
  return 0;
}
// rows R of x (bf16, row stride ld): top k (<= 32) -> vo [R][k] (bf16), io [R][k] (int64); cand / cnt: scratch (cnt zero between calls)
extern "C" int gln_topk(const void* x, int R, int V, int ld, int k, void* vo, void* io, void* cand, uint32_t* cnt, void* stream) {
  if (k < 1 || k > 32 || V < 1 || R < 1 || V % 8 || ld % 8) return -1;
  tk::topk<<<dim3(tk::NCH, R), tk::NW * 32, 0, (cudaStream_t)stream>>>((const bf16*)x, V, ld, k, (bf16*)vo, (int64_t*)io, (float2*)cand, cnt);
  return (int)cudaGetLastError();
}
