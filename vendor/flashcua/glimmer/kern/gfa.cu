// Full (causal) attention of a verify step: T = 16 tokens (the request's last positions), 32 query heads over 2 KV heads, head dim 128, a
// paged bf16 cache [blocks][2][block size][K | V]. Tensor cores (tcgen05, bf16 -> f32): CTA (KV head g, split j) takes the 256 rows (query
// heads 16 g .. 16 g + 15 x tokens) as two tiles of 128 over its keys, in chunks of NC: S = Q K^T into tensor memory (two buffers), the
// softmax on a fixed reference (the model's q / k are RMS-normalized and q x 3.87: |score| <= 64 in log2 units, no running max), P (bf16)
// back into S's columns, O += P V (P from tensor memory). Q and K / V by tensor copies (128-byte swizzle). The splits' sums (O, l) to global memory; once every CTA's
// are there (a grid-wide count), each CTA writes its share of the outputs. Launched as a programmatic dependent: the K / V rows from before
// the step load before the kernel before (which writes the step's q, k, v) is done.
#include <cuda.h>
#include <cudaTypedefs.h>
#include <cuda_fp16.h>
#include "dev.cuh"
using namespace q4;
#ifndef GFA_MINC
#define GFA_MINC 1  // chunks a split takes at least
#endif
#ifndef GFA_PROF
#define GFA_PROF 0
#endif
__device__ unsigned long long g_gfap[160 * 16];

namespace {
DI void stamp(int i) {
  if (GFA_PROF) {
    unsigned long long t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t));
    g_gfap[blockIdx.x * 16 + i] = t;
  }
}
constexpr int T = 16, NH = 32, NKV = 2, HD = 128, NC = 64, NST = 5, NTH = 384, MAXNS = 81, NU = MAXNS / 3;
constexpr int QT = 128 * HD * 2, KVS = 2 * NC * HD * 2;  // bytes: a Q tile, a K / V stage
constexpr int SMEM = 1024 + 2 * QT + NST * KVS;
static_assert(SMEM <= 227 * 1024, "shared memory");
// tcgen05 instruction descriptors: bf16 x bf16 -> f32, M = 128; S: N = NC (B = K, K-major); O: N = 128 (B = V, MN-major)
constexpr uint32_t ID_S = (1u << 4) | (1u << 7) | (1u << 10) | ((uint32_t)(NC >> 3) << 17) | (8u << 24);
constexpr uint32_t ID_O = (1u << 4) | (1u << 7) | (1u << 10) | (1u << 16) | ((uint32_t)(HD >> 3) << 17) | (8u << 24);

struct alignas(64) Args {
  CUtensorMap tq;   // q [T][NH][HD]: boxes of 64 dims x 8 heads x 16 tokens (a tile's half: row = token x 8 + head)
  CUtensorMap tkv;  // the cache [blocks][NKV][block size][256]: boxes of 64 values x br positions
  const int* bt;    // the request's block table
  const int* seq;   // its length (the step's T included)
  bf16* out;        // [T][NH][HD]
  uint2* part;      // [NKV x NS][32][256]: the splits' O / l (fp16), 4 dims of a row
  float* pl;        // [NKV x NS][256]
  uint32_t* cnt;    // 2, zero between launches
  int bs, br, ns;   // block size, positions a box, splits per KV head
  float scale;      // x log2(e)
};
struct Sm {
  alignas(8) uint64_t kvf[NST], kve[NST], qf, sf[2], pf[2], od;
  uint32_t tmem;
};
// 128-byte swizzled tiles: rows of 128 bytes (64 values), 16-byte chunk c of row r at c ^ (r & 7)
DI uint32_t swz(int r, int c) { return r * 128 + ((c ^ (r & 7)) << 4); }
DI uint64_t desc(uint32_t s, uint32_t lbo, uint32_t sbo) {
  return (uint64_t)((s >> 4) & 0x3FFF) | ((uint64_t)((lbo >> 4) & 0x3FFF) << 16) | ((uint64_t)((sbo >> 4) & 0x3FFF) << 32) | (1ull << 46) | (2ull << 61);
}
DI void tma3(uint32_t d, const CUtensorMap* m, int x, int y, int z, uint64_t* bar) {
  asm volatile("cp.async.bulk.tensor.3d.shared::cluster.global.tile.mbarrier::complete_tx::bytes [%0], [%1, {%2, %3, %4}], [%5];" ::"r"(d), "l"(m), "r"(x),
               "r"(y), "r"(z), "r"(sa(bar))
               : "memory");
}
DI void tma4(uint32_t d, const CUtensorMap* m, int x, int y, int z, int w, uint64_t* bar) {
  asm volatile("cp.async.bulk.tensor.4d.shared::cluster.global.tile.mbarrier::complete_tx::bytes [%0], [%1, {%2, %3, %4, %5}], [%6];" ::"r"(d), "l"(m),
               "r"(x), "r"(y), "r"(z), "r"(w), "r"(sa(bar))
               : "memory");
}
DI float ex2(float x) {
  float y;
  asm("ex2.approx.ftz.f32 %0, %1;" : "=f"(y) : "f"(x));
  return y;
}
DI void ld64(uint32_t t, float (&v)[64]) {
  uint32_t* r = reinterpret_cast<uint32_t*>(v);
#pragma unroll
  for (int h = 0; h < 2; h++)
    asm volatile("tcgen05.ld.sync.aligned.32x32b.x32.b32 {%0, %1, %2, %3, %4, %5, %6, %7, %8, %9, %10, %11, %12, %13, %14, %15, %16, %17, %18, %19, %20, %21, "
                 "%22, %23, %24, %25, %26, %27, %28, %29, %30, %31}, [%32];"
                 : "=r"(r[32 * h + 0]), "=r"(r[32 * h + 1]), "=r"(r[32 * h + 2]), "=r"(r[32 * h + 3]), "=r"(r[32 * h + 4]), "=r"(r[32 * h + 5]),
                   "=r"(r[32 * h + 6]), "=r"(r[32 * h + 7]), "=r"(r[32 * h + 8]), "=r"(r[32 * h + 9]), "=r"(r[32 * h + 10]), "=r"(r[32 * h + 11]),
                   "=r"(r[32 * h + 12]), "=r"(r[32 * h + 13]), "=r"(r[32 * h + 14]), "=r"(r[32 * h + 15]), "=r"(r[32 * h + 16]), "=r"(r[32 * h + 17]),
                   "=r"(r[32 * h + 18]), "=r"(r[32 * h + 19]), "=r"(r[32 * h + 20]), "=r"(r[32 * h + 21]), "=r"(r[32 * h + 22]), "=r"(r[32 * h + 23]),
                   "=r"(r[32 * h + 24]), "=r"(r[32 * h + 25]), "=r"(r[32 * h + 26]), "=r"(r[32 * h + 27]), "=r"(r[32 * h + 28]), "=r"(r[32 * h + 29]),
                   "=r"(r[32 * h + 30]), "=r"(r[32 * h + 31])
                 : "r"(t + 32 * h)
                 : "memory");
  asm volatile("tcgen05.wait::ld.sync.aligned;" ::: "memory");
}
DI void st32(uint32_t t, const uint32_t (&r)[32]) {
  asm volatile("tcgen05.st.sync.aligned.32x32b.x32.b32 [%0], {%1, %2, %3, %4, %5, %6, %7, %8, %9, %10, %11, %12, %13, %14, %15, %16, %17, %18, %19, %20, %21, "
               "%22, %23, %24, %25, %26, %27, %28, %29, %30, %31, %32};" ::"r"(t),
               "r"(r[0]), "r"(r[1]), "r"(r[2]), "r"(r[3]), "r"(r[4]), "r"(r[5]), "r"(r[6]), "r"(r[7]), "r"(r[8]), "r"(r[9]), "r"(r[10]), "r"(r[11]), "r"(r[12]),
               "r"(r[13]), "r"(r[14]), "r"(r[15]), "r"(r[16]), "r"(r[17]), "r"(r[18]), "r"(r[19]), "r"(r[20]), "r"(r[21]), "r"(r[22]), "r"(r[23]), "r"(r[24]),
               "r"(r[25]), "r"(r[26]), "r"(r[27]), "r"(r[28]), "r"(r[29]), "r"(r[30]), "r"(r[31])
               : "memory");
  asm volatile("tcgen05.wait::st.sync.aligned;" ::: "memory");
}
DI void mma_ts(uint32_t d, uint32_t a, uint64_t b, uint32_t id, int acc, int issue) {  // (A from tensor memory)
  asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n @q tcgen05.mma.cta_group::1.kind::f16 [%0], [%1], %2, %3, p;\n}\n" ::"r"(d),
               "r"(a), "l"(b), "r"(id), "r"(acc), "r"(issue)
               : "memory");
}
DI void mma(uint32_t d, uint64_t a, uint64_t b, uint32_t id, int acc, int issue) {
  asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n @q tcgen05.mma.cta_group::1.kind::f16 [%0], %1, %2, %3, p;\n}\n" ::"r"(d),
               "l"(a), "l"(b), "r"(id), "r"(acc), "r"(issue)
               : "memory");
}

__global__ void __launch_bounds__(NTH, 1) gfa(const __grid_constant__ Args a) {
  extern __shared__ uint8_t raw[];
  __shared__ Sm sm;
  uint8_t* base = reinterpret_cast<uint8_t*>((reinterpret_cast<uintptr_t>(raw) + 1023) & ~uintptr_t(1023));
  uint8_t *sq = base, *skv = sq + 2 * QT;
  const int th = threadIdx.x, warp = uni(th >> 5), lane = th & 31, G = gridDim.x, c = blockIdx.x, g = c / a.ns, j = c % a.ns;
  if (th == 0) stamp(0);
  asm volatile("griddepcontrol.launch_dependents;" ::: "memory");
  const int seq = __ldg(a.seq), fresh = seq - T;  // (the length: written before the kernel before started)
  const int per = max(GFA_MINC, (seq + a.ns * NC - 1) / (a.ns * NC)) * NC, nse = (seq + per - 1) / per, k0 = j * per, k1 = min(seq, k0 + per);
  const int nch = k1 > k0 ? (k1 - k0 + NC - 1) / NC : 0;
  if (th == 0) {
    for (int i = 0; i < NST; i++) mbar_init(&sm.kvf[i], 1), mbar_init(&sm.kve[i], 1);
    mbar_init(&sm.qf, 1), mbar_init(&sm.od, 1);
    for (int i = 0; i < 2; i++) mbar_init(&sm.sf[i], 1), mbar_init(&sm.pf[i], 256);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  if (warp == 0) tc_alloc(&sm.tmem, 512);
  tc_before();
  __syncthreads();
  tc_after();
  const uint32_t tm = sm.tmem;
  if (th == 0) stamp(1);
  if (warp == 1) {  // ---- loads: K / V chunks (the rows from before the step first), Q. Lane i: the block of the chunk's box i
    const int br = a.br, nb = NC / br;
    const auto ids = [&](int ch) {
      const int key = k0 + ch * NC + lane * br;
      return ch < nch && lane < nb && key < k1 ? __ldg(a.bt + key / a.bs) : 0;
    };
    const auto issue = [&](int ch, int id) {
      const int st = ch % NST, kb = k0 + ch * NC, n = min(nb, (k1 - kb + br - 1) / br);
      uint8_t* d = skv + st * KVS;
      if (n < nb) {  // (rows not loaded: V zeros, not stale bits)
        for (int i = lane; i < (NC - n * br) * 16; i += 32) {
          const int r = n * br + (i >> 4), cc = i & 15;
          *reinterpret_cast<uint4*>(d + NC * HD * 2 + (cc >> 3) * (NC * 128) + swz(r, cc & 7)) = make_uint4(0, 0, 0, 0);
        }
        fence_async();
        __syncwarp();
      }
      if (lane == 0) mbar_expect(&sm.kvf[st], n * br * 512);
      for (int i = 0; i < n; i++) {
        const int b = __shfl_sync(~0u, id, i);
        if (lane == 0)
#pragma unroll
          for (int s4 = 0; s4 < 4; s4++)
            tma4(sa(d + (s4 >> 1) * (NC * HD * 2) + (s4 & 1) * (NC * 128) + i * br * 128), &a.tkv, 64 * s4, (kb + i * br) % a.bs, g, b, &sm.kvf[st]);
      }
    };
    int ch = 0, id = ids(0);
    for (; ch < min(nch, NST) && k0 + (ch + 1) * NC <= fresh; ch++) {  // (rows from before the step)
      const int nx = ids(ch + 1);
      issue(ch, id), id = nx;
    }
    asm volatile("griddepcontrol.wait;" ::: "memory");
    if (lane == 0 && nch > 0) {
      mbar_expect(&sm.qf, 2 * QT);
#pragma unroll
      for (int m = 0; m < 2; m++)
#pragma unroll
        for (int s = 0; s < 2; s++) tma3(sa(sq + m * QT + s * (128 * 128)), &a.tq, 64 * s, g * 16 + m * 8, 0, &sm.qf);
    }
    for (; ch < nch; ch++) {
      if (ch >= NST) mbar_wait(&sm.kve[ch % NST], ((ch / NST) - 1) & 1);
      const int nx = ids(ch + 1);
      issue(ch, id), id = nx;
    }
  } else if (warp == 0) {  // ---- tensor cores
    const int issue = elect_lane();
    if (nch > 0) {
      mbar_wait(&sm.qf, 0);
      tc_after();
      if (lane == 0) stamp(2);
      const auto qk = [&](int ch) {
        const int st = ch % NST, sb = ch & 1;
        mbar_wait(&sm.kvf[st], (ch / NST) & 1);
        tc_after();
        if (lane == 0 && ch == 0) stamp(3);
        const uint32_t k = sa(skv + st * KVS);
#pragma unroll
        for (int m = 0; m < 2; m++)
#pragma unroll
          for (int s = 0; s < HD / 16; s++) {
            const uint32_t qa = sa(sq + m * QT) + (s >> 2) * (128 * 128) + (s & 3) * 32, kb = k + (s >> 2) * (NC * 128) + (s & 3) * 32;
            mma(tm + sb * 128 + m * NC, desc(qa, 16, 1024), desc(kb, 16, 1024), ID_S, s > 0, issue);
          }
        tc_commit_if(&sm.sf[sb], issue);
      };
      qk(0);
      for (int ch = 0; ch < nch; ch++) {
        if (ch + 1 < nch) qk(ch + 1);
        mbar_wait(&sm.pf[ch & 1], (ch >> 1) & 1);
        tc_after();
        const uint32_t v = sa(skv + (ch % NST) * KVS) + NC * HD * 2;
#pragma unroll
        for (int m = 0; m < 2; m++)
#pragma unroll
          for (int s = 0; s < NC / 16; s++)  // (16 keys a step: 8 columns of P; two 8-row groups of both 64-dim slabs of V)
            mma_ts(tm + 256 + m * HD, tm + (ch & 1) * 128 + m * NC + s * 8, desc(v + s * 2048, NC * 128, 1024), ID_O, ch > 0 || s > 0, issue);
        tc_commit_if(&sm.kve[ch % NST], issue);
      }
      tc_commit_if(&sm.od, issue);
      if (lane == 0) stamp(4);
    }
  } else if (warp >= 4) {  // ---- softmax (tile m, rows 32 qd .. 32 qd + 31; row = token x 8 + head), then the CTA's sums
    const int w = warp - 4, m = w >> 2, qd = w & 3, r = qd * 32 + lane, pos = fresh + (r >> 3);
    const uint32_t lq = (uint32_t)(qd * 32) << 16;
    float l = 0.0f;
    for (int ch = 0; ch < nch; ch++) {
      const int sb = ch & 1, kb = k0 + ch * NC, lim = min(pos + 1, k1) - kb;  // (keys kb + e, e < lim)
      mbar_wait(&sm.sf[sb], (ch >> 1) & 1);
      tc_after();
      float s[64];
      ld64(tm + lq + sb * 128 + m * NC, s);
      uint32_t pw[32];
      if (lim >= NC) {
#pragma unroll
        for (int e = 0; e < 64; e += 2) {
          const __nv_bfloat162 h = __floats2bfloat162_rn(ex2(s[e] * a.scale), ex2(s[e + 1] * a.scale));
          const float2 hf = __bfloat1622float2(h);
          l += hf.x + hf.y;  // (the sum of what P V adds)
          pw[e >> 1] = *reinterpret_cast<const uint32_t*>(&h);
        }
      } else {  // (the chunk's keys from lim on: masked)
#pragma unroll
        for (int e = 0; e < 64; e += 2) {
          const float p0 = e < lim ? ex2(s[e] * a.scale) : 0.0f, p1 = e + 1 < lim ? ex2(s[e + 1] * a.scale) : 0.0f;
          const __nv_bfloat162 h = __floats2bfloat162_rn(p0, p1);
          const float2 hf = __bfloat1622float2(h);
          l += hf.x + hf.y;
          pw[e >> 1] = *reinterpret_cast<const uint32_t*>(&h);
        }
      }
      st32(tm + lq + sb * 128 + m * NC, pw);  // (P over S's first 32 columns)
      tc_before();
      mbar_arrive(&sm.pf[sb]);
    }
    if (nch > 0) {
      mbar_wait(&sm.od, 0);
      tc_after();
      if (w == 0 && lane == 0) stamp(5);
      uint2* po = a.part + (size_t)(g * a.ns + j) * 32 * 256 + m * 128 + r;
      const float il = l > 0.0f ? 1.0f / l : 0.0f;  // (no keys of this row here: l = 0)
#pragma unroll
      for (int h = 0; h < 2; h++) {
        float o[64];
        ld64(tm + lq + 256 + m * HD + 64 * h, o);
#pragma unroll
        for (int e = 0; e < 16; e++) {
          const __half2 x = __floats2half2_rn(o[4 * e] * il, o[4 * e + 1] * il), y = __floats2half2_rn(o[4 * e + 2] * il, o[4 * e + 3] * il);
          __stcg(po + (16 * h + e) * 256, make_uint2(*reinterpret_cast<const uint32_t*>(&x), *reinterpret_cast<const uint32_t*>(&y)));
        }
      }
      __stcg(a.pl + (size_t)(g * a.ns + j) * 256 + m * 128 + r, l);
    }
  }
  tc_before();
  __syncthreads();
  tc_after();
  if (th == 0) stamp(6);
  if (warp == 0) tc_free(tm, 512);
  // ---- every CTA's sums there: CTA (g, j) writes items [8192 j / ns, 8192 (j + 1) / ns) of KV head g (4 dims x row), 3 threads an item (a
  // third of the splits with keys each, their loads at once)
  if (th == 0) {
    __threadfence();
    atomicAdd(a.cnt, 1u);
    while (*reinterpret_cast<volatile uint32_t*>(a.cnt) < (uint32_t)G) __nanosleep(32);
    __threadfence();
    stamp(7);
  }
  __syncthreads();
  {
    const int i0 = 8192 * j / a.ns, i1 = 8192 * (j + 1) / a.ns, sub = th >> 7, it = i0 + (th & 127), d4 = it >> 8, rr = it & 255;
    const bool on = it < i1;
    uint2 x[NU];
    float lj[NU];
#pragma unroll
    for (int u = 0; u < NU; u++) {
      const int jj = sub + 3 * u;
      const size_t cta = (size_t)(g * a.ns + jj);
      x[u] = on && jj < nse ? __ldcg(a.part + (cta * 32 + d4) * 256 + rr) : make_uint2(0, 0);
      lj[u] = on && jj < nse ? __ldcg(a.pl + cta * 256 + rr) : 0.0f;
    }
    float4 o = make_float4(0.0f, 0.0f, 0.0f, 0.0f);
    float l = 0.0f;
#pragma unroll
    for (int u = 0; u < NU; u++) {
      const float2 p = __half22float2(*reinterpret_cast<const __half2*>(&x[u].x)), q = __half22float2(*reinterpret_cast<const __half2*>(&x[u].y));
      o.x += lj[u] * p.x, o.y += lj[u] * p.y, o.z += lj[u] * q.x, o.w += lj[u] * q.y, l += lj[u];
    }
    float4* rs = reinterpret_cast<float4*>(skv);
    float* rl = reinterpret_cast<float*>(skv + 3 * 128 * 16);
    rs[th] = o, rl[th] = l;
    __syncthreads();
    if (sub == 0 && on) {
#pragma unroll
      for (int u = 1; u < 3; u++) {
        const float4 y = rs[th + 128 * u];
        o.x += y.x, o.y += y.y, o.z += y.z, o.w += y.w, l += rl[th + 128 * u];
      }
      const float il = 1.0f / l;
      const int m = rr >> 7, r = rr & 127, t = r >> 3, h = g * 16 + m * 8 + (r & 7);
      __nv_bfloat162* d = reinterpret_cast<__nv_bfloat162*>(a.out + ((size_t)t * NH + h) * HD + 4 * d4);
      d[0] = __floats2bfloat162_rn(o.x * il, o.y * il), d[1] = __floats2bfloat162_rn(o.z * il, o.w * il);
    }
  }
  if (th == 0) stamp(8);
  if (th == 0 && atomicAdd(a.cnt + 1, 1u) == (uint32_t)G - 1) a.cnt[0] = 0, a.cnt[1] = 0;
}

PFN_cuTensorMapEncodeTiled_v12000 encode() {
  static PFN_cuTensorMapEncodeTiled_v12000 f = [] {
    void* p = nullptr;
    cudaDriverEntryPointQueryResult q;
    return cudaGetDriverEntryPointByVersion("cuTensorMapEncodeTiled", &p, 12000, cudaEnableDefault, &q) == cudaSuccess && q == cudaDriverEntryPointSuccess
               ? (PFN_cuTensorMapEncodeTiled_v12000)p
               : nullptr;
  }();
  return f;
}
}  // namespace

extern "C" int gfa_prof(unsigned long long* o) { return (int)cudaMemcpyFromSymbol(o, g_gfap, sizeof(g_gfap)); }
// o[0]: CTAs -> o[1]: bytes of the launch's arguments; o[2], o[3]: floats of part, pl
extern "C" int gfa_sizes(int* o) {
  const int ns = o[0] / NKV;
  o[1] = sizeof(Args), o[2] = NKV * ns * 256 * HD / 2, o[3] = NKV * ns * 256;
  return 0;
}
// The arguments of a launch (into `args`, gfa_sizes' o[1] bytes, 64-byte aligned): q [T][NH][HD] (contiguous), the cache [blocks][NKV][bs][256]
// (strides sb, sh, sp in values; positions contiguous), the request's block table and length (int32), out [T][NH][HD], part / pl (gfa_sizes),
// cnt (2 zeros), ctas (2 x splits), the softmax scale x log2(e)
extern "C" int gfa_args(void* args, const void* q, const void* kv, int64_t nblocks, int64_t sb, int64_t sh, int64_t sp, int bs, const int* bt,
                        const int* seq, void* out, float* part, float* pl, uint32_t* cnt, int ctas, float scale) {
  const auto enc = encode();
  const int br = bs < NC ? bs : NC;
  if (!enc) return -1;
  if (sp != 256 || br < 8 || bs % br || NC % br || (sb | sh) % 8) return -2;
  Args& a = *reinterpret_cast<Args*>(args);
  {
    const cuuint64_t dims[3] = {HD, NH, T}, str[2] = {HD * 2, NH * HD * 2};
    const cuuint32_t box[3] = {64, 8, T}, el[3] = {1, 1, 1};
    if (enc(&a.tq, CU_TENSOR_MAP_DATA_TYPE_BFLOAT16, 3, const_cast<void*>(q), dims, str, box, el, CU_TENSOR_MAP_INTERLEAVE_NONE, CU_TENSOR_MAP_SWIZZLE_128B,
            CU_TENSOR_MAP_L2_PROMOTION_L2_256B, CU_TENSOR_MAP_FLOAT_OOB_FILL_NONE))
      return -3;
  }
  {
    const cuuint64_t dims[4] = {256, (cuuint64_t)bs, NKV, (cuuint64_t)nblocks}, str[3] = {(cuuint64_t)sp * 2, (cuuint64_t)sh * 2, (cuuint64_t)sb * 2};
    const cuuint32_t box[4] = {64, (cuuint32_t)br, 1, 1}, el[4] = {1, 1, 1, 1};
    if (enc(&a.tkv, CU_TENSOR_MAP_DATA_TYPE_BFLOAT16, 4, const_cast<void*>(kv), dims, str, box, el, CU_TENSOR_MAP_INTERLEAVE_NONE, CU_TENSOR_MAP_SWIZZLE_128B,
            CU_TENSOR_MAP_L2_PROMOTION_L2_256B, CU_TENSOR_MAP_FLOAT_OOB_FILL_NONE))
      return -4;
  }
  a.bt = bt, a.seq = seq, a.out = (bf16*)out, a.part = reinterpret_cast<uint2*>(part), a.pl = pl, a.cnt = cnt;
  a.bs = bs, a.br = br, a.ns = ctas / NKV, a.scale = scale;
  if (a.ns > MAXNS || a.ns < 64) return -5;  // (an item a thread of 128: 8192 / ns <= 128)
  return 0;
}
extern "C" int gfa_launch(const void* args, void* stream) {
  static const cudaError_t set = cudaFuncSetAttribute(gfa, cudaFuncAttributeMaxDynamicSharedMemorySize, SMEM);
  if (set) return (int)set;
  const Args& a = *reinterpret_cast<const Args*>(args);
  cudaLaunchConfig_t cfg = {};
  cfg.gridDim = dim3(NKV * a.ns), cfg.blockDim = dim3(NTH), cfg.dynamicSmemBytes = SMEM, cfg.stream = (cudaStream_t)stream;
  cudaLaunchAttribute at[1];
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization, at[0].val.programmaticStreamSerializationAllowed = 1;
  cfg.attrs = at, cfg.numAttrs = 1;
  return (int)cudaLaunchKernelEx(&cfg, gfa, a);
}
