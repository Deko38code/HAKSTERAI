// Muse Glimmer 1.5's drafter (DFlash2: Qwen3 layers with grouped token convolutions around attention and the MLP), the 16 tokens of one
// block: one launch runs a list of steps (Args::ops) with one CTA per SM, from layer l's attention output to layer l + 1's attention inputs
// (launch 0: from the embeddings; the last: to the final norm). Attention itself is not here.
//
// glk.cu's design. Every product runs on the tensor cores as NVFP4 x NVFP4 (M = 128 weight rows a tile, K = 256 a stage), the activation
// as 4 NVFP4 pieces (N = 64 columns: piece * 16 + token) with a scale per (piece, token): the W4A16 projections' weights as stored, the
// kernel projections' bf16 weights as 4 NVFP4 pieces too (a tile: 32 output rows x 4 pieces, their sums added into the same words).
// Streaming SMs (CTAs NSV ..) run the products, their partial sums self-validating 64-bit words added to global memory; service SMs
// (CTA t: token t) the per-token steps, and the q / k / v tiles' finish. The tile of gate_up whose first unit an epilogue holds is finished
// there: silu(gate) x up as down's operand, pieces on a scale from the previous steps' largest value (G: a running maximum per layer).
//
// A layer: h = norm(x + r) (r <- x + r), c = kernel_projection(h) (per token: [side][tap][416 groups]), conv(h, c[0]) -> q / k / v,
// attention, o, conv(o, c[1]); the same around the MLP. conv(x, c)[t] = (base[0] + c[t][0][g]) x[t] + (base[1] + c[t][1][g]) x[t - 1].
#include "dev.cuh"
using namespace q4;

#ifndef GLD_PDL
#define GLD_PDL 1
#endif
namespace {
constexpr int H = 6656, FF = 19968, NH = 32, NKV = 8, HD = 128, QD = NH * HD, QKV = QD + 2 * NKV * HD, NG = H / 16, KP = 4 * NG, KPP = 3;  // (KPP: a kernel projection's NVFP4 pieces, interleaved by tiles of 128 rows)
constexpr int TM = 16, NS = 8, NSV = 16, INFL = 4, RU = 2, RD = 2, RS = 58;
constexpr int SA = 16384 + 2048, B64 = 8 * 1024 + 2048, STAGE = SA + B64;
constexpr int SVC = 3 * H * 2 + 2 * NG * 4 + 4 * (H / 128) + 16 * NG * 16, SMEM = NS * STAGE > SVC ? NS * STAGE : SVC;
static_assert(SMEM <= 227 * 1024 - 3 * 1024, "shared memory (static: 3 KB)");
enum Type : int { N0, AO, GO, N1, GKM, C0, GU, GD, N2, GKA, C1, GQ };
enum : int { P_O, P_KM, P_GU, P_D, P_KA, P_Q };  // the products' pieces' scales: pinv + 128 slot ([piece * 16 + token]; GU's [64]: G)
enum : int { C_AO, C_N1, C_C0, C_N2, C_C1, C_DONE, C_GO, C_GKM, C_GD, C_GKA, C_D, C_AG = C_D + FF / 256, C_AT = C_AG + 8, NCNT = C_AT + 1 };
constexpr int CS = 32;  // (u32) the counters' stride
typedef unsigned long long u64;

struct Lay {
  const uint8_t *wo, *wgu, *wd, *wq, *wka, *wkm;  // packed stages [M / 128][K / 256][SA] (gate_up: 64 gate rows, the same 64 up rows a tile)
  const float *so, *sgu, *sd, *sq, *ska, *skm;    // per weight row: its global scale
  const bf16 *nin, *npa, *qn, *kn;                // input / post-attention norms (x w); q / k norms [HD]
  const bf16 *ba, *bm;                            // attention_conv's / mlp_conv's base kernels [2 sides][2 taps][H]
  bf16 *kc, *vc;                                  // the layer's K / V cache (bases)
  float* gm;                                      // down's operand: the running maximum of |silu(gate) x up|
};
struct Args {
  Lay lay[2];                 // the launch's layers l, l + 1
  int nops, T;
  int ops[12][3];             // type, layer (0 / 1), flag (N2: the final norm follows)
  const bf16 *attn, *emb;     // [T][QD] attention output; [T][H] embeddings (N0)
  bf16 *h, *hn1, *hn2, *out, *q;  // [T][H] residual stream; post-attention / input norms' outputs; final norm's output; [T][QD] queries
  float* dka;                 // [T][2 taps][NG] attention_conv's output-side coefficients (C1 -> the next launch's N1)
  const bf16* fnorm;
  const void* cs;             // rope [pos][cos 64 | sin 64], float32 (cs32) or bf16
  int cs32;
  const int64_t *pos, *slot;  // [T]
  int64_t kv_sb, kv_sp, kv_sh;
  int kv_bs;
  float eps;
  u64 *yo, *ykm, *yg, *yd, *yka, *yq;   // sums [16][M out]
  float* pinv;                          // [6][128]
  uint8_t *bo, *bkm, *bgu, *bd, *bka, *bq;  // B operands [K / 256][B64]
  uint32_t* cnt;                        // [NCNT * CS], zero between launches
  u64* prof;                            // (or null) [CTA][96] global timer: 0 start, 1 + s step done (service) / operand in, 13 + s products issued, 25 + s sums out, 37 end
  struct {                              // (kv null: none) the last layer's attention, first (16 tokens of one request)
    const bf16* kv;                     // its cache (K | V rows; the kv strides above)
    const int *bt, *seq;                // the request's block table and length (the 16 new tokens included)
    int wl;                             // key j visible to the token at position p when j >= p - wl
    float scale;                        // softmax scale x log2(e)
    float* part;                        // [8 groups][chunks][64 rows][HD] the CTAs' partial outputs
    float2* ml;                         // [8][chunks][64] their (max, sum)
  } at;
};
struct Gm {
  const uint8_t* w;
  const float* ws;
  const uint8_t* b;
  u64* y;
  int M, K, Mo, KS, U, R, split, n, kp;  // Mo: the sums' row length; kp: a kernel projection (tiles of 32 outputs x 4 pieces)
};
struct Rd {
  int t0, nt, k0, ks, v0, v1;
};
DI bool is_gemm(int t) { return t == GO || t == GKM || t == GU || t == GD || t == GKA || t == GQ; }
DI int pslot(int t) { return t == GO ? P_O : t == GKM ? P_KM : t == GU ? P_GU : t == GD ? P_D : t == GKA ? P_KA : P_Q; }
DI Gm gemm0(const Args& a, int type, const Lay& L) {
  Gm g;
  if (type == GO) g = Gm{L.wo, L.so, a.bo, a.yo, H, QD, H};
  else if (type == GKM) g = Gm{L.wkm, L.skm, a.bkm, a.ykm, KPP * KP, H, KP};
  else if (type == GU) g = Gm{L.wgu, L.sgu, a.bgu, a.yg, 2 * FF, H, 2 * FF};
  else if (type == GD) g = Gm{L.wd, L.sd, a.bd, a.yd, H, FF, H};
  else if (type == GKA) g = Gm{L.wka, L.ska, a.bka, a.yka, KPP * KP, H, KP};
  else g = Gm{L.wq, L.sq, a.bq, a.yq, QKV, H, QKV};
  g.KS = g.K / 256, g.U = g.M / 128 * g.KS;
  g.R = type == GU ? RU : type == GD ? RD : 1, g.split = type == GD, g.n = 0, g.kp = type == GKM || type == GKA;
  return g;
}
DI int rbd(int r, int R, int n) { return r == 0 ? 0 : r == R ? n : R == 2 && RS > 0 ? RS : n * r / R; }
DI Rd rnd(const Gm& g, int r, int c, int nc) {
  const int T = g.M / 128;
  Rd d;
  if (g.split == 0) d.t0 = 4 * rbd(r, g.R, T / 4), d.nt = (r + 1 == g.R ? T : 4 * rbd(r + 1, g.R, T / 4)) - d.t0, d.k0 = 0, d.ks = g.KS;
  else d.t0 = 0, d.nt = T, d.k0 = rbd(r, g.R, g.KS), d.ks = rbd(r + 1, g.R, g.KS) - d.k0;
  const long long ur = (long long)d.nt * d.ks;
  d.v0 = (int)(ur * c / nc), d.v1 = (int)(ur * (c + 1) / nc);
  return d;
}
DI int unit(const Gm& g, const Rd& d, int v) { return (d.t0 + v / d.ks) * g.KS + d.k0 + v % d.ks; }
DI Gm gemm(const Args& a, int type, const Lay& L, int c, int nc) {
  Gm g = gemm0(a, type, L);
  for (int r = 0; r < g.R; r++) {
    const Rd d = rnd(g, r, c, nc);
    g.n += d.v1 - d.v0;
  }
  return g;
}
DI int cta_of(int u, int U, int nc) { return ((u + 1) * nc + U - 1) / U - 1; }
DI uint32_t parts(const Gm& g, int tile, int nc) {  // (a tile's sum words' parts)
  uint32_t p = 0;
  for (int r = 0; r < g.R; r++) {
    const Rd d = rnd(g, r, 0, nc);
    if (tile < d.t0 || tile >= d.t0 + d.nt) continue;
    const int ur = d.nt * d.ks, f = (tile - d.t0) * d.ks;
    p += cta_of(f + d.ks - 1, ur, nc) - cta_of(f, ur, nc) + 1;
  }
  return p;
}

struct Ring {
  uint32_t n = 0, i = 0, ph = 0;
  DI void next() { n++; if (++i == NS) i = 0, ph ^= 1; }
};
struct Sm {
  alignas(8) uint64_t fa[NS], fb[NS], empty[NS], af[2], ae[2], pib[2], atd;  // (atd: the attention's borrowed ring stages free)
  alignas(16) bf16 xs[16 * 64];  // gate_up's tile: up, then silu(gate) x up [token][feature]
  uint32_t tmem;
  float red[32], pi[2][65];
};
DI void stamp(const Args& a, int k) {
  if (a.prof) {
    u64 t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    a.prof[blockIdx.x * 96 + k] = t;
  }
}
DI bool has(const Args& a, int type) {
  for (int s = 0; s < a.nops; s++)
    if (a.ops[s][0] == type) return true;
  return false;
}
DI uint32_t ld_acq(const uint32_t* p) {
  uint32_t v;
  asm volatile("ld.acquire.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI void watch(const uint32_t* p, uint32_t v) {
  while ((int)(ld_relaxed(p) - v) < 0) __nanosleep(64);
}
DI void watch64(const u64* p, uint32_t parts) {
  while (((uint32_t)ld64(p) ^ parts) & 255u) __nanosleep(64);
}
DI void wait_ge(const uint32_t* p, uint32_t v) {
  while ((int)(ld_acq(p) - v) < 0) __nanosleep(20);
}
DI void fence_pa() { asm volatile("fence.proxy.async.global;" ::: "memory"); }
DI void after_prev() {
  if (GLD_PDL) asm volatile("griddepcontrol.wait;" ::: "memory");
}
DI void signal(uint32_t* p, uint32_t v) { asm volatile("red.release.gpu.global.add.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory"); }
DI void red_add(uint32_t* p, uint32_t v) { asm volatile("red.relaxed.gpu.global.add.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory"); }
DI void prefetch(const void* p, uint32_t bytes) { asm volatile("cp.async.bulk.prefetch.L2.global [%0], %1;" ::"l"(p), "r"(bytes) : "memory"); }
DI u64 fix28(float v) {
  const float a = fabsf(v) * 268435456.0f;
  const uint32_t hi = __float2uint_rz(a * 2.3283064365386963e-10f);
  const uint32_t lo = __float2uint_rn(a - (float)hi * 4294967296.0f);
  const u64 m = ((u64)hi << 32) + lo;
  return v < 0.0f ? (u64)0 - m : m;
}
DI void sum_add(u64* p, float v) { asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p), "l"((fix28(v) << 8) + 1ull) : "memory"); }
DI void rb2(float& a, float& b) {
  const __nv_bfloat162 h = __floats2bfloat162_rn(a, b);
  a = __low2float(h), b = __high2float(h);
}
DI float rcpa(float x) { float r; asm("rcp.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float sum_val(u64 v) {
  const uint32_t l = (uint32_t)v, h = (uint32_t)(v >> 32);
  float fh, fl;
  asm("cvt.rn.f32.s32 %0, %1;" : "=f"(fh) : "r"((int)h >> 8));
  asm("cvt.rn.f32.u32 %0, %1;" : "=f"(fl) : "r"(__funnelshift_r(l, h, 8)));
  return __fmaf_rn(fh, 4294967296.0f, fl) * (1.0f / 268435456.0f);
}
DI ulonglong2 ld64x2(const u64* p) {
  ulonglong2 v;
  asm volatile("ld.global.cg.v2.u64 {%0, %1}, [%2];" : "=l"(v.x), "=l"(v.y) : "l"(p) : "memory");
  return v;
}
DI float e4m3f(uint32_t c) { const uint8_t b = (uint8_t)c; return float(*reinterpret_cast<const __nv_fp8_e4m3*>(&b)); }
DI float2 e2m1x2f(uint32_t byte) {
  uint32_t h;
  asm("{\n .reg .b8 b;\n cvt.u8.u32 b, %1;\n cvt.rn.f16x2.e2m1x2 %0, b;\n}" : "=r"(h) : "r"(byte));
  return __half22float2(*reinterpret_cast<const __half2*>(&h));
}
// 16 values of column n of a B stage (64 columns) at block bl (0 .. 15): e2m1 codes and their e4m3 scale
DI void bput(uint8_t* st, int n, int bl, uint32_t w0, uint32_t w1, uint32_t c8) {
  *reinterpret_cast<uint2*>(st + (n >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (n & 7) * 16 + (bl & 1) * 8) = make_uint2(w0, w1);
  st[64 * 128 + (bl >> 2) * 512 + (n & 31) * 16 + (n >> 5) * 4 + (bl & 3)] = (uint8_t)c8;
}
template <bool DQ>
DI void codes(const float (&x)[16], float inv, uint32_t& w0, uint32_t& w1, float (&dq)[16]) {
  w0 = w1 = 0;
#pragma unroll
  for (int q = 0; q < 4; q++) {
    const uint32_t a = fp4x2(x[2 * q] * inv, x[2 * q + 1] * inv), b = fp4x2(x[8 + 2 * q] * inv, x[9 + 2 * q] * inv);
    w0 |= a << (8 * q), w1 |= b << (8 * q);
    if (DQ) {
      const float2 u = e2m1x2f(a), v = e2m1x2f(b);
      dq[2 * q] = u.x, dq[2 * q + 1] = u.y, dq[8 + 2 * q] = v.x, dq[9 + 2 * q] = v.y;
    }
  }
}
// block i (16 values) of token t as 4 NVFP4 pieces into B (stages [i / 16]), piece p on the global scale gs 8^p (its codes rounded up: none
// saturates; the rest stays below a scale)
DI void pieces1(float (&x)[16], float gs, int i, int t, uint8_t* B) {
  float pg = 1.0f / gs;
#pragma unroll
  for (int p = 0; p < 4; p++, gs *= 8.0f, pg *= 0.125f) {
    float bm = 0.0f;
#pragma unroll
    for (int k = 0; k < 16; k++) bm = fmaxf(bm, fabsf(x[k]));
    const float s = bm * gs * (1.0f / 6.0f);
    uint32_t c8 = f8code(s);
    float sc = e4m3f(c8);
    if (sc < s && c8 < 0x7Eu) c8++, sc = e4m3f(c8);
    const float inv = sc > 0.0f ? gs * rcpa(sc) : 0.0f, back = sc * pg;
    uint32_t w0, w1;
    float dq[16];
    if (p < 3) {
      codes<true>(x, inv, w0, w1, dq);
#pragma unroll
      for (int k = 0; k < 16; k++) x[k] = __fmaf_rn(-dq[k], back, x[k]);
    } else codes<false>(x, inv, w0, w1, dq);
#ifndef GLD_NOPUT
    bput(B + (i >> 4) * B64, p * 16 + t, i & 15, w0, w1, c8);
#else
    if (w0 == 0x12345 && w1 == 7 && c8 == 3) B[0] = 1;
#endif
  }
}

namespace att {
constexpr int KW = 48, HPC = 4, WPH = 3, AW = HPC * WPH, KC = WPH * KW, NCH = (2048 + 16 - 1 + KC - 1) / KC;
constexpr int NGR = NKV * (NH / NKV / HPC), GRID = NGR * NCH, ROWS = HPC * 16, RSA = HD + 8, SKV = KC * 256, SM = 2 * SKV + AW * 16 * 8;
constexpr int AST = NS - (SM + STAGE - 1) / STAGE, KEYS = NCH * KC;
static_assert(AW == 12 && NGR == 8 && (WPH - 1) * ROWS * RSA * 4 <= 2 * SKV && KC * 16 % (AW * 32) == 0 && (ROWS + NCH - 1) / NCH * 64 <= AW * 32 && AST > 0,
              "attention layout");
DI void cp16(uint32_t d, const void* s) { asm volatile("cp.async.cg.shared.global [%0], [%1], 16;" ::"r"(d), "l"(s) : "memory"); }
DI void ldm4(uint32_t (&r)[4], uint32_t a) {
  asm volatile("ldmatrix.sync.aligned.m8n8.x4.shared.b16 {%0,%1,%2,%3}, [%4];" : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]) : "r"(a));
}
DI void ldm4t(uint32_t (&r)[4], uint32_t a) {
  asm volatile("ldmatrix.sync.aligned.m8n8.x4.trans.shared.b16 {%0,%1,%2,%3}, [%4];" : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]) : "r"(a));
}
DI void mma(float (&d)[4], const uint32_t (&a)[4], uint32_t b0, uint32_t b1) {
  asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.bf16.bf16.f32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
               : "+f"(d[0]), "+f"(d[1]), "+f"(d[2]), "+f"(d[3]) : "r"(a[0]), "r"(a[1]), "r"(a[2]), "r"(a[3]), "r"(b0), "r"(b1));
}
DI uint32_t pk(float a, float b) {
  const __nv_bfloat162 h = __floats2bfloat162_rn(a, b);
  return *reinterpret_cast<const uint32_t*>(&h);
}
DI void bar() { bar_sync(7, AW * 32); }
}  // namespace att
#ifndef GLD_ATR
#define GLD_ATR 2  // the weight stream of the attention's CTAs starts: 1 once the borrowed stages are not needed, 2 once the attention is done
#endif
#ifndef GLD_ATGS
#define GLD_ATGS 8.0f  // o_proj's operand from the attention: the static first scale of its pieces
#endif
DI bool has_att(const Args& a, int gn) { return a.at.kv != nullptr && a.T == 16 && gn >= att::GRID; }
DI void attention(const Args& a, Sm& sm, uint8_t* ring, int c) {
  using namespace att;
  uint8_t *sk = ring + AST * STAGE, *sv = sk + SKV;  // K / V rows of 16 chunks of 16 B; chunk c of row r at c ^ (r & 7)
  float2* wml = reinterpret_cast<float2*>(sk + 2 * SKV);  // [AW][16] each warp's (max, sum), log2 units
  const int tid = threadIdx.x - 128, lane = tid & 31, w = tid >> 5, rank = c % NCH, grp = c / NCH;
  const int g = grp / (NH / NKV / HPC), h = w % HPC, j = w / HPC, hq = g * (NH / NKV) + grp % (NH / NKV / HPC) * HPC + h;
  float* part = a.at.part + (size_t)grp * NCH * ROWS * HD;
  float2* pml = a.at.ml + grp * NCH * ROWS;
  // (the block table, the length and the rows before this step's: written before the launch before started)
  const int seq = *a.at.seq, hi = seq - 1, lo = max(0, seq - 16 - a.at.wl), k0 = lo + rank * KC, fresh = seq - 16;
  constexpr int NIT = KC * 16 / (AW * 32);
  const bf16* src[NIT];  // (every row's address: the block table is read before the launch before is done)
#pragma unroll
  for (int it = 0; it < NIT; it++) {
    const int i = tid + it * AW * 32, r = i >> 4, cc = i & 15, key = min(k0 + r, hi);
    src[it] = a.at.kv + (int64_t)__ldg(a.at.bt + key / a.kv_bs) * a.kv_sb + g * a.kv_sh + (int64_t)(key % a.kv_bs) * a.kv_sp + cc * 8;
  }
  const auto load = [&](bool after) {
#pragma unroll
    for (int it = 0; it < NIT; it++) {
      const int i = tid + it * AW * 32, r = i >> 4, cc = i & 15, key = min(k0 + r, hi);
      if ((key >= fresh) != after) continue;
      const int o = r * 256 + ((cc ^ (r & 7)) << 4);
      cp16(sa(sk + o), src[it]), cp16(sa(sv + o), src[it] + HD);
    }
    asm volatile("cp.async.commit_group;" ::: "memory");
  };
  load(false);
  after_prev();
  if (tid == 0) stamp(a, 85);
  load(true);
  const int gq = lane >> 2, cq = lane & 3, mi = lane >> 3, r8 = lane & 7, kb = j * KW;
  uint32_t qa[8][4];
  {
    const uint32_t* q0 = reinterpret_cast<const uint32_t*>(a.q + ((size_t)gq * NH + hq) * HD);
    const uint32_t* q1 = reinterpret_cast<const uint32_t*>(a.q + ((size_t)(gq + 8) * NH + hq) * HD);
#pragma unroll
    for (int kk = 0; kk < 8; kk++)
      qa[kk][0] = __ldcg(q0 + 8 * kk + cq), qa[kk][1] = __ldcg(q1 + 8 * kk + cq), qa[kk][2] = __ldcg(q0 + 8 * kk + 4 + cq), qa[kk][3] = __ldcg(q1 + 8 * kk + 4 + cq);
  }
  asm volatile("cp.async.wait_all;" ::: "memory");
  bar();
  if (tid == 0) stamp(a, 89);
  float m0, m1, l0, l1, o[16][4];
  m0 = -INFINITY, m1 = -INFINITY, l0 = 0.0f, l1 = 0.0f;
#pragma unroll
  for (int n = 0; n < 16; n++) o[n][0] = o[n][1] = o[n][2] = o[n][3] = 0.0f;
  if (k0 + kb <= hi) {
    float s[KW / 8][4];  // S = Q K^T: KW / 8 tiles of 8 keys
#pragma unroll
    for (int jn = 0; jn < KW / 8; jn++) s[jn][0] = s[jn][1] = s[jn][2] = s[jn][3] = 0.0f;
#pragma unroll
    for (int kp = 0; kp < 4; kp++) {
      uint32_t b[KW / 8][4];
#pragma unroll
      for (int jn = 0; jn < KW / 8; jn++) ldm4(b[jn], sa(sk + (kb + 8 * jn + r8) * 256 + (((4 * kp + mi) ^ r8) << 4)));
#pragma unroll
      for (int jn = 0; jn < KW / 8; jn++) mma(s[jn], qa[2 * kp], b[jn][0], b[jn][1]);
#pragma unroll
      for (int jn = 0; jn < KW / 8; jn++) mma(s[jn], qa[2 * kp + 1], b[jn][2], b[jn][3]);
    }
    const int p0 = fresh + gq, p1 = p0 + 8;  // the mask; the rows' (tokens gq, gq + 8) max and exponentials
#pragma unroll
    for (int jn = 0; jn < KW / 8; jn++)
#pragma unroll
      for (int e = 0; e < 4; e++) {
        const int key = k0 + kb + 8 * jn + 2 * cq + (e & 1), p = e < 2 ? p0 : p1;
        s[jn][e] = key <= hi && key >= p - a.at.wl ? s[jn][e] * a.at.scale : -INFINITY;  // (non-causal: the block's later keys too)
        if (e < 2) m0 = fmaxf(m0, s[jn][e]);
        else m1 = fmaxf(m1, s[jn][e]);
      }
    m0 = fmaxf(m0, __shfl_xor_sync(~0u, m0, 1)), m0 = fmaxf(m0, __shfl_xor_sync(~0u, m0, 2));
    m1 = fmaxf(m1, __shfl_xor_sync(~0u, m1, 1)), m1 = fmaxf(m1, __shfl_xor_sync(~0u, m1, 2));
    const float u0 = m0 == -INFINITY ? 0.0f : m0, u1 = m1 == -INFINITY ? 0.0f : m1;
#pragma unroll
    for (int jn = 0; jn < KW / 8; jn++) {
      s[jn][0] = exp2f(s[jn][0] - u0), s[jn][1] = exp2f(s[jn][1] - u0), s[jn][2] = exp2f(s[jn][2] - u1), s[jn][3] = exp2f(s[jn][3] - u1);
      l0 += s[jn][0] + s[jn][1], l1 += s[jn][2] + s[jn][3];
    }
    l0 += __shfl_xor_sync(~0u, l0, 1), l0 += __shfl_xor_sync(~0u, l0, 2);
    l1 += __shfl_xor_sync(~0u, l1, 1), l1 += __shfl_xor_sync(~0u, l1, 2);
#pragma unroll
    for (int kk = 0; kk < KW / 16; kk++) {  // O = P V: 16 tiles of 8 dims, KW / 16 steps of 16 keys
      const uint32_t pa[4] = {pk(s[2 * kk][0], s[2 * kk][1]), pk(s[2 * kk][2], s[2 * kk][3]), pk(s[2 * kk + 1][0], s[2 * kk + 1][1]),
                              pk(s[2 * kk + 1][2], s[2 * kk + 1][3])};
      const int key = kb + 16 * kk + (mi & 1) * 8 + r8;
#pragma unroll
      for (int np = 0; np < 8; np++) {
        uint32_t b[4];
        ldm4t(b, sa(sv + key * 256 + (((2 * np + (mi >> 1)) ^ r8) << 4)));
        mma(o[2 * np], pa, b[0], b[1]), mma(o[2 * np + 1], pa, b[2], b[3]);
      }
    }
  }
  __syncwarp();
  if (tid == 0) stamp(a, 86);
  // the warps of a head -> the CTA's partial (warp j = 0 sums; the others' through the K / V space)
  if (cq == 0) wml[w * 16 + gq] = make_float2(m0, l0), wml[w * 16 + gq + 8] = make_float2(m1, l1);
  bar();
  float M0 = -INFINITY, M1 = -INFINITY;
#pragma unroll
  for (int jj = 0; jj < WPH; jj++) M0 = fmaxf(M0, wml[(h + HPC * jj) * 16 + gq].x), M1 = fmaxf(M1, wml[(h + HPC * jj) * 16 + gq + 8].x);
  const float f0 = m0 == -INFINITY ? 0.0f : exp2f(m0 - M0), f1 = m1 == -INFINITY ? 0.0f : exp2f(m1 - M1);
  const int r0 = h * 16 + gq, r1 = r0 + 8;
  float* buf = reinterpret_cast<float*>(sk);  // [WPH - 1][ROWS][RSA]
  if (j > 0) {
    float* b = buf + (j - 1) * ROWS * RSA;
#pragma unroll
    for (int n = 0; n < 16; n++) {
      *reinterpret_cast<float2*>(b + r0 * RSA + 8 * n + 2 * cq) = make_float2(f0 * o[n][0], f0 * o[n][1]);
      *reinterpret_cast<float2*>(b + r1 * RSA + 8 * n + 2 * cq) = make_float2(f1 * o[n][2], f1 * o[n][3]);
    }
  }
  bar();
  if (j == 0) {
    float L0 = 0.0f, L1 = 0.0f;
#pragma unroll
    for (int jj = 0; jj < WPH; jj++) {
      const float2 x0 = wml[(h + HPC * jj) * 16 + gq], x1 = wml[(h + HPC * jj) * 16 + gq + 8];
      L0 += x0.x == -INFINITY ? 0.0f : exp2f(x0.x - M0) * x0.y, L1 += x1.x == -INFINITY ? 0.0f : exp2f(x1.x - M1) * x1.y;
    }
    float* pp = part + (size_t)rank * ROWS * HD;
#pragma unroll
    for (int n = 0; n < 16; n++) {
      float2 x0 = make_float2(f0 * o[n][0], f0 * o[n][1]), x1 = make_float2(f1 * o[n][2], f1 * o[n][3]);
#pragma unroll
      for (int jj = 0; jj < WPH - 1; jj++) {
        const float2 y0 = *reinterpret_cast<const float2*>(buf + jj * ROWS * RSA + r0 * RSA + 8 * n + 2 * cq);
        const float2 y1 = *reinterpret_cast<const float2*>(buf + jj * ROWS * RSA + r1 * RSA + 8 * n + 2 * cq);
        x0.x += y0.x, x0.y += y0.y, x1.x += y1.x, x1.y += y1.y;
      }
      __stcg(reinterpret_cast<float2*>(pp + r0 * HD + 8 * n + 2 * cq), x0), __stcg(reinterpret_cast<float2*>(pp + r1 * HD + 8 * n + 2 * cq), x1);
    }
    if (cq == 0) __stcg(pml + rank * ROWS + r0, make_float2(M0, L0)), __stcg(pml + rank * ROWS + r1, make_float2(M1, L1));
  }
  bar();  // (the borrowed stages are free; the partials written)
  if (tid == 0) {
    signal(a.cnt + CS * (C_AG + grp), 1);
    wait_ge(a.cnt + CS * (C_AG + grp), NCH);
    stamp(a, 87);
  }
  bar();
  // the group's CTAs all done: rows of the group (two dims a thread) over its CTAs
  const int row = rank * ROWS / NCH + tid / 64, d = 2 * (tid % 64);
  if (row < (rank + 1) * ROWS / NCH) {
    float2 v[NCH], pv[NCH];
#pragma unroll
    for (int cc = 0; cc < NCH; cc++) v[cc] = __ldcg(pml + cc * ROWS + row), pv[cc] = __ldcg(reinterpret_cast<const float2*>(part + ((size_t)cc * ROWS + row) * HD + d));
    float mx = -INFINITY, l = 0.0f, x = 0.0f, y = 0.0f;
#pragma unroll
    for (int cc = 0; cc < NCH; cc++) mx = fmaxf(mx, v[cc].x);
#pragma unroll
    for (int cc = 0; cc < NCH; cc++) {
      const float e = exp2f(v[cc].x - mx);
      l += e * v[cc].y, x += e * pv[cc].x, y += e * pv[cc].y;
    }
    const int t = row % 16, hh = g * (NH / NKV) + grp % (NH / NKV / HPC) * HPC + row / 16;
    const __nv_bfloat162 o2 = __floats2bfloat162_rn(x / l, y / l);
    *reinterpret_cast<__nv_bfloat162*>(const_cast<bf16*>(a.attn) + (size_t)t * QD + hh * HD + d) = o2;
    *reinterpret_cast<float2*>(reinterpret_cast<float*>(sk) + (row - rank * ROWS / NCH) * HD + d) = __bfloat1622float2(o2);
  }
  {  // attention -> o_proj's operand (pieces on a static first scale): thread (row, block of 16)
    bar();
    const int rr = tid >> 3, b = tid & 7, row2 = rank * ROWS / NCH + rr;
    if (row2 < (rank + 1) * ROWS / NCH) {
      const int t = row2 % 16, hh = g * (NH / NKV) + grp % (NH / NKV / HPC) * HPC + row2 / 16, i = hh * (HD / 16) + b;
      const float* av = reinterpret_cast<const float*>(sk) + rr * HD + b * 16;
      float x[16];
#pragma unroll
      for (int k = 0; k < 16; k++) x[k] = av[k];
      pieces1(x, GLD_ATGS, i, t, a.bo);
    }
    if (c == 0 && tid < 64) a.pinv[128 * P_O + tid] = 1.0f / (GLD_ATGS * float(1 << (3 * (tid >> 4))));
    fence_pa();
  }
  bar();
  if (tid == 0) signal(a.cnt + CS * C_AT, 1), stamp(a, 88);
  if (tid == 0) mbar_arrive(&sm.atd);
}

DI void tc_ld16_nw(uint32_t t, uint32_t* r) {  // (no wait)
  asm volatile("tcgen05.ld.sync.aligned.32x32b.x16.b32 {%0, %1, %2, %3, %4, %5, %6, %7, %8, %9, %10, %11, %12, %13, %14, %15}, [%16];"
               : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]), "=r"(r[4]), "=r"(r[5]), "=r"(r[6]), "=r"(r[7]), "=r"(r[8]), "=r"(r[9]),
                 "=r"(r[10]), "=r"(r[11]), "=r"(r[12]), "=r"(r[13]), "=r"(r[14]), "=r"(r[15])
               : "r"(t) : "memory");
}
// ------------------------------------------------------------------------------------------------ service SMs: the token group (warps 0-12)
// thread i of service CTA t (416 threads): block i of token t's row of H (features 16 i .. 16 i + 15: conv group i)
constexpr int NT = H / 16;
static_assert(NT % 32 == 0 && NT <= 512 && NT >= QD / 16, "the token group");
DI int tix() { return (int)threadIdx.x; }
DI void tbar() { bar_sync(3, NT); }
DI float bred(float v, float* s, bool mx) {
  v = mx ? warp_max(fabsf(v)) : warp_sum(v);
  const int w = threadIdx.x >> 5;
  tbar();
  if ((threadIdx.x & 31) == 0) s[w] = v;
  tbar();
  float r = s[0];
#pragma unroll
  for (int i = 1; i < NT / 32; i++) r = mx ? fmaxf(r, s[i]) : r + s[i];
  return r;
}
DI float2 bred2(float sum, float mx, float* s) {  // (the block's sum, its maximum of mx >= 0)
  sum = warp_sum(sum), mx = warp_max(mx);
  const int w = threadIdx.x >> 5;
  tbar();
  if ((threadIdx.x & 31) == 0) s[w] = sum, s[16 + w] = mx;
  tbar();
  float2 r = make_float2(s[0], s[16]);
#pragma unroll
  for (int i = 1; i < NT / 32; i++) r.x += s[i], r.y = fmaxf(r.y, s[16 + i]);
  return r;
}
template <int N>
DI void rbn(float* x) {
#pragma unroll
  for (int k = 0; k < N; k += 2) rb2(x[k], x[k + 1]);
}
// token t's bf16 activation (thread i: block i, on) as 4 NVFP4 pieces into B, on a scale from am (>= the row's largest |value|); 1 / scales
// to pinv
DI void pieces_am(float (&x)[16], float am, bool on, int i, int t, uint8_t* B, float* pinv) {
  const float gs = am > 0.0f ? 64.0f * 6.0f / am : 1.0f;
  if (on) pieces1(x, gs, i, t, B);
  if (i == 0) {
    float pg = 1.0f / gs;
#pragma unroll
    for (int p = 0; p < 4; p++, pg *= 0.125f) pinv[p * 16 + t] = pg;
  }
}
DI void pieces(float (&x)[16], bool on, int i, int t, uint8_t* B, float* pinv, float* red) {
  float am = 0.0f;
  if (on)
#pragma unroll
    for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
  pieces_am(x, bred(am, red, true), on, i, t, B, pinv);
}
DI void unpack(const uint4& u, const uint4& v, float (&x)[16]) {
  const V8 a = *reinterpret_cast<const V8*>(&u), b = *reinterpret_cast<const V8*>(&v);
#pragma unroll
  for (int k = 0; k < 8; k++) x[k] = f(a.v[k]), x[8 + k] = f(b.v[k]);
}
DI void ldrow(const bf16* p, int i, float (&x)[16]) {
  const V8 a = ld8(p + i * 16), b = ld8(p + i * 16 + 8);
#pragma unroll
  for (int k = 0; k < 8; k++) x[k] = f(a.v[k]), x[8 + k] = f(b.v[k]);
}
DI void ldrow_cg(const bf16* p, int i, float (&x)[16]) {  // (another SM's stores of this launch)
  unpack(__ldcg(reinterpret_cast<const uint4*>(p + i * 16)), __ldcg(reinterpret_cast<const uint4*>(p + i * 16 + 8)), x);
}
DI void strow(bf16* p, int i, const float (&x)[16]) {
  V8 a, b;
#pragma unroll
  for (int k = 0; k < 8; k++) a.v[k] = __float2bfloat16(x[k]), b.v[k] = __float2bfloat16(x[8 + k]);
  st8(p + i * 16, a), st8(p + i * 16 + 8, b);
}
struct Row {  // 16 bf16 values (a thread's block of a constant row), loaded ahead
  uint4 a, b;
  DI void load(const bf16* p) { a = __ldg(reinterpret_cast<const uint4*>(p)), b = __ldg(reinterpret_cast<const uint4*>(p + 8)); }
  DI void get(float (&x)[16]) const { unpack(a, b, x); }
};
// thread i's 16 sums (block i) of rows y0 and (two) y1, complete (a watcher has seen the counter): n parts each -> bf16-rounded floats
DI bool bad2(const ulonglong2& v, uint32_t n) { return (((uint32_t)v.x ^ n) | ((uint32_t)v.y ^ n)) & 255u; }
// (landed in shared memory by coalesced loads, chunk c (16 bytes) at swz(c), so that thread i's chunks 8 i + k are bank-conflict free; a
// chunk still short read again)
DI int swz(int c) { return (c & ~7) | ((c ^ (c >> 3)) & 7); }
DI void take16(const Args& a, int sb, const u64* y0, const u64* y1, bool two, uint32_t n, uint8_t* land, float (&x)[16], float (&xp)[16]) {
  const int i = tix();
#pragma unroll
  for (int k = 0; k < 8; k++) {
    const int c = k * NT + i;
    asm volatile("cp.async.cg.shared.global [%0], [%1], 16;" ::"r"(sa(land + swz(c) * 16)), "l"(y0 + 2 * c) : "memory");
    if (two) asm volatile("cp.async.cg.shared.global [%0], [%1], 16;" ::"r"(sa(land + (8 * NT + swz(c)) * 16)), "l"(y1 + 2 * c) : "memory");
  }
  asm volatile("cp.async.wait_all;" ::: "memory");
  tbar();
  if (i == 0) stamp(a, sb);
  int rounds = 1;
#pragma unroll
  for (int k = 0; k < 8; k++) {
    ulonglong2 v = *reinterpret_cast<const ulonglong2*>(land + (8 * i + (k ^ (i & 7))) * 16);
    while (bad2(v, n)) __nanosleep(64), v = ld64x2(y0 + 16 * i + 2 * k), rounds++;
    x[2 * k] = sum_val(v.x), x[2 * k + 1] = sum_val(v.y);
  }
  rbn<16>(x);
  if (two) {
#pragma unroll
    for (int k = 0; k < 8; k++) {
      ulonglong2 v = *reinterpret_cast<const ulonglong2*>(land + (8 * NT + 8 * i + (k ^ (i & 7))) * 16);
      while (bad2(v, n)) __nanosleep(64), v = ld64x2(y1 + 16 * i + 2 * k), rounds++;
      xp[2 * k] = sum_val(v.x), xp[2 * k + 1] = sum_val(v.y);
    }
    rbn<16>(xp);
  }
  if (a.prof) atomicMax(reinterpret_cast<unsigned long long*>(a.prof + blockIdx.x * 96 + sb + 1), (unsigned long long)rounds);
}
DI void zero16(u64* y) {
#pragma unroll
  for (int k = 0; k < 8; k++) __stcg(reinterpret_cast<ulonglong2*>(y) + k * NT + tix(), make_ulonglong2(0ull, 0ull));
}
// x <- bf16(conv): (b0 + d0) x + (b1 + d1) xp (prev: the token has one before it in the block)
DI void conv(float (&x)[16], const float (&xp)[16], bool prev, const Row& B0, const Row& B1, float d0, float d1) {
  float b0[16], b1[16];
  B0.get(b0), B1.get(b1);
#pragma unroll
  for (int k = 0; k < 16; k++) x[k] = (b0[k] + d0) * x[k] + (prev ? (b1[k] + d1) * xp[k] : 0.0f);
  rbn<16>(x);
}
// x (float32) <- bf16(bf16(x rsqrt(mean(x^2) + eps)) w) (vLLM's rms_norm); returns a bound of the result's largest |value| in the row
DI float normw(float (&x)[16], const Row& W, float eps, float* red) {
  float w[16], ss = 0.0f, mw = 0.0f;
  W.get(w);
#pragma unroll
  for (int k = 0; k < 16; k++) ss += x[k] * x[k], mw = fmaxf(mw, fabsf(x[k] * w[k]));
  const float2 r2 = bred2(ss, mw, red);
  const float r = rsqrtf(r2.x * (1.0f / H) + eps);
#pragma unroll
  for (int k = 0; k < 16; k++) x[k] *= r;
  rbn<16>(x);
#pragma unroll
  for (int k = 0; k < 16; k++) x[k] *= w[k];
  rbn<16>(x);
  return r2.y * r * 1.01f;
}
// The per-token steps of CTA t. Shared memory: hs token t's residual, hk its last norm's output, hp token t - 1's, dk its mlp_conv
// output-side coefficients (C0 -> N2), pt the parts of o's / down's / the kernel projections' tiles' sums.
struct Svc {
  bf16 *hs, *hk, *hp;
  float* dk;
  uint8_t (*pt)[H / 128];
  uint8_t* land;  // [16 NT][16 bytes]: two rows of sums
  DI Svc(uint8_t* smem) {
    land = smem;
    hs = reinterpret_cast<bf16*>(smem + 16 * NT * 16), hk = hs + H, hp = hk + H;
    dk = reinterpret_cast<float*>(hp + H);
    pt = reinterpret_cast<uint8_t(*)[H / 128]>(dk + 2 * NG);
  }
};
DI void token_step(const Args& a, Sm& sm, const Svc& v, int s, int t, int gn) {
  const int i = tix(), ty = a.ops[s][0];
  const Lay& L = a.lay[a.ops[s][1]];
  const bool prev = t % 16 > 0;
  float x[16], xp[16];
  if (ty == AO) {  // the attention output -> o_proj's operand (QD / 16 = 256 blocks)
    const bool on = i < QD / 16;
    if (on) ldrow_cg(a.attn + t * QD, i, x);
    pieces(x, on, i, t, a.bo, a.pinv + 128 * P_O, sm.red);
    fence_pa();
    tbar();
    if (i == 0) signal(a.cnt + CS * C_AO, 1);
    return;
  }
  if (ty == C0 || ty == C1) {  // the kernel projection's output -> conv(h, c[0]) -> gate_up's / q k v's operand
    const bool m = ty == C0;
    Row B0, B1;
    B0.load((m ? L.bm : L.ba) + i * 16), B1.load((m ? L.bm : L.ba) + H + i * 16);
    const Gm g = gemm(a, m ? GKM : GKA, L, 0, gn);
    if (i == 0) watch(a.cnt + CS * (m ? C_GKM : C_GKA), g.U);
    ldrow(v.hk, i, x);
    if (prev) ldrow(v.hp, i, xp);
    tbar();
    const int sb = 40 + 6 * (m ? 1 : 3);
    if (i == 0) stamp(a, sb);
    u64* y = g.y + (size_t)t * KP + i;  // (this thread's coefficients: words i + NG q, q = side * 2 + tap)
    u64 w[4];
#pragma unroll
    for (int q = 0; q < 4; q++) w[q] = ld64(y + q * NG);
    float d[4];
#pragma unroll
    for (int q = 0; q < 4; q++) {
      const uint32_t n = v.pt[m ? 2 : 3][(q * NG + i) >> 7];
      while (((uint32_t)w[q] ^ n) & 255u) __nanosleep(100), w[q] = ld64(y + q * NG);
      d[q] = rb(sum_val(w[q]));
      __stcg(reinterpret_cast<unsigned long long*>(y + q * NG), 0ull);
    }
    if (m) v.dk[i] = d[2], v.dk[NG + i] = d[3];
    else a.dka[t * 2 * NG + i] = d[2], a.dka[t * 2 * NG + NG + i] = d[3];
    if (i == 0) stamp(a, sb + 1);
    conv(x, xp, prev, B0, B1, d[0], d[1]);
    if (m && t == 0 && i == 0) {  // down's operand: G from the running maximum (decayed), its pieces' 1 / scales
      const float mx = fmaxf(__ldcg(L.gm), 1e-6f), G = 42.0f / mx;
      *L.gm = mx * 0.97f;
      a.pinv[128 * P_GU + 64] = G;
      float pg = 1.0f / G;
      for (int p = 0; p < 4; p++, pg *= 0.125f)
        for (int k = 0; k < 16; k++) a.pinv[128 * P_D + p * 16 + k] = pg;
    }
    if (i == 0) stamp(a, sb + 2);
    float am = 0.0f;
#pragma unroll
    for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
    am = bred(am, sm.red, true);
    if (i == 0) stamp(a, sb + 5);
    pieces_am(x, am, true, i, t, m ? a.bgu : a.bq, a.pinv + 128 * (m ? P_GU : P_Q));
    if (i == 0) stamp(a, sb + 3);
    fence_pa();
    tbar();
    if (i == 0) stamp(a, sb + 4);
    if (i == 0) signal(a.cnt + CS * (m ? C_C0 : C_C1), 1);
    return;
  }
  const bool fin = ty == N2 && a.ops[s][2];
  Row W;
  W.load((ty == N1 ? L.npa : fin ? a.fnorm : ty == N0 ? L.nin : a.lay[a.ops[s][1] + 1].nin) + i * 16);
  if (ty == N0) {  // the embeddings (the residual) -> layer 0's input norm
    ldrow(a.emb + t * H, i, x);
    strow(v.hs, i, x), strow(a.h + t * H, i, x);
  } else {  // N1, N2: o's / down's output, conv(.., c[1]), + residual
    Row B0, B1;
    const bf16* bb = (ty == N1 ? L.ba : L.bm) + 2 * H + i * 16;
    B0.load(bb), B1.load(bb + H);
    float d0, d1;
    if (ty == N1) d0 = __ldcg(a.dka + t * 2 * NG + i), d1 = __ldcg(a.dka + t * 2 * NG + NG + i);
    else d0 = v.dk[i], d1 = v.dk[NG + i];
    const Gm g = gemm(a, ty == N1 ? GO : GD, L, 0, gn);
    if (i == 0) stamp(a, 40 + 6 * (ty == N1 ? 0 : 2));
    if (i == 0) watch(a.cnt + CS * (ty == N1 ? C_GO : C_GD), g.U);
    tbar();
    if (i == 0) stamp(a, 41 + 6 * (ty == N1 ? 0 : 2));
    take16(a, 80 + 2 * (ty == N1 ? 0 : 1), g.y + (size_t)t * H, g.y + (size_t)(t - 1) * H, prev, v.pt[ty == N1 ? 0 : 1][i >> 3], v.land, x, xp);
    conv(x, xp, prev, B0, B1, d0, d1);
    float r[16];
    ldrow(v.hs, i, r);
#pragma unroll
    for (int k = 0; k < 16; k++) x[k] += r[k], r[k] = x[k];  // (x: float32, the norm's input; the residual rounded)
    rbn<16>(r);
    strow(v.hs, i, r);
    if (i == 0) stamp(a, 42 + 6 * (ty == N1 ? 0 : 2));
  }
  const float am = normw(x, W, a.eps, sm.red);
  if (i == 0 && ty != N0) stamp(a, 43 + 6 * (ty == N1 ? 0 : 2));
  if (fin) {  // the final norm
    strow(a.out + t * H, i, x);
    ldrow(v.hs, i, x);
    strow(a.h + t * H, i, x);
    if (i == 0) signal(a.cnt + CS * C_N2, 1), wait_ge(a.cnt + CS * C_N2, a.T);
    tbar();
    zero16(a.yd + (size_t)t * H);
    return;
  }
  // x: the norm's output: kept, to global for token t + 1's conv, as pieces for the kernel projection
  strow(v.hk, i, x);
  bf16* hn = ty == N1 ? a.hn1 : a.hn2;
  strow(hn + t * H, i, x);
  pieces_am(x, am, true, i, t, ty == N1 ? a.bkm : a.bka, a.pinv + 128 * (ty == N1 ? P_KM : P_KA));
  if (i == 0 && ty != N0) stamp(a, 44 + 6 * (ty == N1 ? 0 : 2));
  fence_pa();
  tbar();
  if (i == 0 && ty != N0) stamp(a, 45 + 6 * (ty == N1 ? 0 : 2));
  const int cn = ty == N1 ? C_N1 : C_N2;
  if (i == 0) signal(a.cnt + CS * cn, 1), wait_ge(a.cnt + CS * cn, a.T);  // (then every token has read row t - 1: the sums can go)
  tbar();
  if (ty != N0) zero16((ty == N1 ? a.yo : a.yd) + (size_t)t * H);
  if (prev) ldrow_cg(hn + (t - 1) * H, i, xp), strow(v.hp, i, xp);
  if (ty == N2) ldrow(v.hs, i, x), strow(a.h + t * H, i, x);
}
DI void token_init(const Args& a, const Svc& v, int t, int gn) {
  const int i = tix();
  if (i < 4 * (H / 128)) {
    const int k = i / (H / 128), tile = i % (H / 128);
    const int ty = k == 0 ? GO : k == 1 ? GD : k == 2 ? GKM : GKA;
    const Gm g = gemm0(a, ty, a.lay[0]);  // (the same for every layer)
    uint32_t n = 0;
    if (!g.kp) n = parts(g, tile, gn);
    else if (tile < KP / 128)  // (a kernel projection's output tile: the sums of its pieces' tiles)
      for (int p = 0; p < KPP; p++) n += parts(g, tile * KPP + p, gn);
    v.pt[k][tile] = (uint8_t)n;
  }
  if (!has(a, N0)) {
    float x[16];
    ldrow(a.h + t * H, i, x);
    strow(v.hs, i, x);
  }
}
// q / k / v's tile (a head), tokens 4 qt .. 4 qt + 3, by one warp: lane l has features 2 l, 2 l + 1, 64 + 2 l, 65 + 2 l
DI void fin_gq(const Args& a, const Lay& L, const Gm& g, int tile, int qt, int gn) {
  const int lane = threadIdx.x & 31, t0 = 4 * qt, nt = min(a.T - t0, 4);
  if (nt <= 0) return;
  const uint32_t n = parts(g, tile, gn);
  if (lane == 0) watch64(g.y + (size_t)(t0 + nt - 1) * QKV + tile * 128 + 127, n);
  __syncwarp();
  ulonglong2 v[4][2];
  for (;;) {
    uint32_t bad = 0;
#pragma unroll
    for (int k = 0; k < 4; k++)
      if (k < nt) {
        const u64* py = g.y + (size_t)(t0 + k) * QKV + tile * 128 + 2 * lane;
        v[k][0] = ld64x2(py), v[k][1] = ld64x2(py + 64);
        bad |= (((uint32_t)v[k][0].x ^ n) | ((uint32_t)v[k][0].y ^ n) | ((uint32_t)v[k][1].x ^ n) | ((uint32_t)v[k][1].y ^ n)) & 255u;
      }
    if (!__any_sync(~0u, bad)) break;
    __nanosleep(100);
  }
#pragma unroll
  for (int k = 0; k < 4; k++) {
    if (k >= nt) break;
    const int t = t0 + k;
    u64* py = g.y + (size_t)t * QKV + tile * 128 + 2 * lane;
    float x[4] = {sum_val(v[k][0].x), sum_val(v[k][0].y), sum_val(v[k][1].x), sum_val(v[k][1].y)};
    rb2(x[0], x[1]), rb2(x[2], x[3]);
    __stcg(reinterpret_cast<ulonglong2*>(py), make_ulonglong2(0ull, 0ull)), __stcg(reinterpret_cast<ulonglong2*>(py + 64), make_ulonglong2(0ull, 0ull));
    if (tile < NH + NKV) {  // q / k: the head's norm, rope (neox: feature j with j + 64)
      const bf16* nw = tile < NH ? L.qn : L.kn;
      const float r = rsqrtf(warp_sum(x[0] * x[0] + x[1] * x[1] + x[2] * x[2] + x[3] * x[3]) * (1.0f / HD) + a.eps);
      const float2 w0 = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(nw + 2 * lane));
      const float2 w1 = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(nw + 64 + 2 * lane));
      x[0] *= r, x[1] *= r, x[2] *= r, x[3] *= r;
      rb2(x[0], x[1]), rb2(x[2], x[3]);
      x[0] *= w0.x, x[1] *= w0.y, x[2] *= w1.x, x[3] *= w1.y;
      rb2(x[0], x[1]), rb2(x[2], x[3]);
      float2 co, si;
      if (a.cs32) {
        const float* cs = reinterpret_cast<const float*>(a.cs) + a.pos[t] * HD;
        co = __ldg(reinterpret_cast<const float2*>(cs + 2 * lane)), si = __ldg(reinterpret_cast<const float2*>(cs + 64 + 2 * lane));
      } else {
        const bf16* cs = reinterpret_cast<const bf16*>(a.cs) + a.pos[t] * HD;
        co = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(cs + 2 * lane));
        si = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(cs + 64 + 2 * lane));
      }
      const float u0 = x[0], u1 = x[1], v0 = x[2], v1 = x[3];
      x[0] = u0 * co.x - v0 * si.x, x[2] = v0 * co.x + u0 * si.x;
      x[1] = u1 * co.y - v1 * si.y, x[3] = v1 * co.y + u1 * si.y;
    }
    bf16* d;
    if (tile < NH) d = a.q + t * QD + tile * 128;
    else {
      const int64_t sl = a.slot[t];
      if (sl < 0) continue;
      d = (tile < NH + NKV ? L.kc : L.vc) + (sl / a.kv_bs) * a.kv_sb + (sl % a.kv_bs) * a.kv_sp + ((tile - NH) % NKV) * a.kv_sh;
    }
    *reinterpret_cast<__nv_bfloat162*>(d + 2 * lane) = __floats2bfloat162_rn(x[0], x[1]);
    *reinterpret_cast<__nv_bfloat162*>(d + 64 + 2 * lane) = __floats2bfloat162_rn(x[2], x[3]);
  }
}
DI void service(const Args& a, Sm& sm, uint8_t* smem, int c, int nc) {
  const int warp = threadIdx.x >> 5, gn = nc - NSV;
  const bool tok = c < a.T && warp < NT / 32;
  const Svc v(smem);
  if (tok) token_init(a, v, c, gn);
  if (tok) tbar();
#pragma unroll 1
  for (int s = 0; s < a.nops; s++) {
    const int ty = a.ops[s][0];
    const Lay& L = a.lay[a.ops[s][1]];
    if (!is_gemm(ty)) {
      if (tok) token_step(a, sm, v, s, c, gn);
    } else if (ty == GQ) {
      const Gm g = gemm(a, ty, L, 0, gn);
#pragma unroll 1
      for (int k = c + NSV * warp; k < g.M / 128 * 4; k += NSV * 16) fin_gq(a, L, g, k >> 2, k & 3, gn);
    }
    if (threadIdx.x == 0) stamp(a, 1 + s);
  }
}

__global__ void __launch_bounds__(512, 1) gld(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ Sm sm;
  const int th = threadIdx.x, lane = th & 31, nc = gridDim.x;
  const int warp = uni(th >> 5);
  if (GLD_PDL) asm volatile("griddepcontrol.launch_dependents;" ::: "memory");
  if (blockIdx.x < NSV) {
    after_prev();
    if (th == 0) stamp(a, 0);
    service(a, sm, ring, blockIdx.x, nc);
    __syncthreads();
    if (th == 0 && atomicAdd(a.cnt + CS * C_DONE, 1u) == (uint32_t)nc - 1)
      for (int i = 0; i < NCNT; i++) a.cnt[CS * i] = 0;
    return;
  }
  const int c = blockIdx.x - NSV, gn = nc - NSV;
  if (th == 0) {
    for (int i = 0; i < NS; i++) mbar_init(&sm.fa[i], 1), mbar_init(&sm.fb[i], 1), mbar_init(&sm.empty[i], 1);
    for (int i = 0; i < 2; i++) mbar_init(&sm.af[i], 1), mbar_init(&sm.ae[i], 128), mbar_init(&sm.pib[i], 32);
    mbar_init(&sm.atd, 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  if (warp == 2) tc_alloc(&sm.tmem, 256);
  tc_before();
  __syncthreads();
  tc_after();
  const uint32_t tm = sm.tmem;
  const bool at = has_att(a, gn) && c < att::GRID;  // (this CTA's warps 4-15 run the attention first)
  if (warp != 0 && !(at && warp >= 4)) after_prev();
  if (th == 0) stamp(a, 0);
  if (at && warp >= 4) attention(a, sm, ring, c);

  if (warp == 0) {  // ---- weight stream (from the start: the weights do not depend on the kernel before)
    const int issue = lane == 0;
    const uint64_t once = evict_first();
    Ring r;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
        const Rd d = rnd(g, rr, c, gn);
#pragma unroll 1
        for (int v = d.v0; v < d.v1; v++, r.next()) {
          const int u = unit(g, d, v);
          if (r.n >= NS) mbar_wait(&sm.empty[r.i], r.ph ^ 1);
          else if (at && (GLD_ATR == 2 || r.i >= att::AST)) mbar_wait(&sm.atd, 0);  // (the borrowed stages; 2: none before the attention's done)
          if (r.n >= INFL) {
            const uint32_t m = r.n - INFL;
            mbar_wait(&sm.fa[m % NS], (m / NS) & 1);
          }
          mbar_expect_if(sa(&sm.fa[r.i]), SA, issue);
          bulk_load_if(sa(ring + r.i * STAGE), (uint64_t)(g.w + (size_t)u * SA), SA, sa(&sm.fa[r.i]), once, issue);
        }
      }
    }
  } else if (warp == 1) {  // ---- operand stream (acquire loads only: a fence would wait for this SM's bulk copies)
    const int issue = lane == 0;
    const uint64_t keep = evict_normal();
    Ring r;
    int np = 0;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
      if (ty != GD && g.n > 0) {
        const bool atb = ty == GO && has_att(a, gn);  // (o_proj's operand from the attention's CTAs)
        const int pc = atb ? C_AT : ty == GO ? C_AO : ty == GKM ? C_N1 : ty == GU ? C_C0 : ty == GKA ? C_N2 : C_C1;
        if (lane == 0) wait_ge(a.cnt + CS * pc, atb ? att::GRID : a.T), fence_pa();
        __syncwarp();
      }
      if (lane == 0) stamp(a, 1 + s);
      if (g.n > 0) {  // the pieces' scales (and G), for the epilogue
        const float* pv = a.pinv + 128 * pslot(ty);
        float* pi = sm.pi[np & 1];
        pi[lane] = __ldcg(pv + lane), pi[32 + lane] = __ldcg(pv + 32 + lane);
        if (lane == 0) pi[64] = __ldcg(pv + 64);
        mbar_arrive(&sm.pib[np & 1]);
        np++;
      }
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
        const Rd d = rnd(g, rr, c, gn);
        int ok = ty == GD ? d.v0 : d.v1;  // units whose operand is known to be there
#pragma unroll 1
        for (int u = d.v0; u < d.v1; u++, r.next()) {
          const int k = d.k0 + u % d.ks;
          if (u >= ok) {
            for (;;) {
              const int v = ok + lane;
              const bool there = v >= d.v1 || (int)(ld_acq(a.cnt + CS * (C_D + d.k0 + v % d.ks)) - 8u) >= 0;
              const uint32_t miss = __ballot_sync(~0u, !there);
              const int n = miss ? __ffs(miss) - 1 : 32;
              if (n) { ok += n; break; }
              __nanosleep(20);
            }
            if (lane == 0) fence_pa();
            __syncwarp();
          }
          if (r.n >= NS) mbar_wait(&sm.empty[r.i], r.ph ^ 1);
          mbar_expect_if(sa(&sm.fb[r.i]), B64, issue);
          bulk_load_if(sa(ring + r.i * STAGE + SA), (uint64_t)(g.b + (size_t)k * B64), B64, sa(&sm.fb[r.i]), keep, issue);
        }
      }
    }
  } else if (warp == 2) {  // ---- tensor cores
    const int issue = elect_lane();
    const uint32_t sfa = tm + 128, sfb = tm + 160;
    const uint32_t idesc = (1u << 7) | (1u << 10) | ((uint32_t)(64 >> 3) << 17) | (8u << 24), boff = 64 / 8 * 1024;
    Ring r;
    int seg = 0;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
        const Rd d = rnd(g, rr, c, gn);
#pragma unroll 1
        for (int u = d.v0; u < d.v1; seg++) {
          const int end = min(d.v1, (u / d.ks + 1) * d.ks), j = seg & 1;
          if (seg >= 2) mbar_wait(&sm.ae[j], ((seg >> 1) - 1) & 1), tc_after();
          const uint32_t acc = tm + j * 64;
#pragma unroll 1
          for (const int first = u; u < end; u++, r.next()) {
            mbar_wait(&sm.fa[r.i], r.ph);
            mbar_wait(&sm.fb[r.i], r.ph);
            tc_after();
            const uint32_t a0 = sa(ring + r.i * STAGE), b0 = a0 + SA, sb0 = b0 + boff;
#pragma unroll
            for (int q = 0; q < 4; q++) tc_cp_sf(sfa + 4 * q, a0 + 16384 + 512 * q, issue), tc_cp_sf(sfb + 4 * q, sb0 + 512 * q, issue);
#pragma unroll
            for (int q = 0; q < 4; q++)
              asm volatile("{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n"
                           " @q tcgen05.mma.cta_group::1.kind::mxf4nvf4.block_scale.block16 [%0], %1, %2, %3, [%6], [%7], p;\n}\n"
                           ::"r"(acc), "l"(desc_a(a0 + q * A_STEP)), "l"(desc_b(b0 + q * B_STEP)), "r"(idesc), "r"((u != first || q) ? 1 : 0), "r"(issue),
                           "r"(sfa + 4 * q), "r"(sfb + 4 * q) : "memory");
            tc_commit_if(&sm.empty[r.i], issue);
          }
          tc_commit_if(&sm.af[j], issue);
        }
      }
      if (lane == 0) stamp(a, 13 + s);
    }
  } else if (warp >= 4 && warp < 8) {  // ---- epilogue
    const int qd = warp & 3, row = qd * 32 + lane, et = th - 128;
    int seg = 0, np = 0;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Lay& L = a.lay[a.ops[s][1]];
      const Gm g = gemm(a, ty, L, c, gn);
      if (g.n == 0) continue;
      const float* pi = sm.pi[np & 1];
      mbar_wait(&sm.pib[np & 1], (np >> 1) & 1);
      np++;
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
        const Rd d = rnd(g, rr, c, gn);
#pragma unroll 1
        for (int u = d.v0; u < d.v1; seg++) {
          const int tile = d.t0 + u / d.ks, end = min(d.v1, (u / d.ks + 1) * d.ks), j = seg & 1;
          const bool head = u % d.ks == 0 && d.k0 == 0;
          u = end;
          const float ws = __ldg(g.ws + tile * 128 + row);
          const bool hf = ty == GU && head;
          const uint32_t npt = hf ? parts(g, tile, gn) : 0u;
          u64* y = g.y + (g.kp ? tile / KPP * 128 : tile * 128) + row;
          u64 o[TM];
          if (hf && npt > 1)
#pragma unroll
            for (int t = 0; t < TM; t++) o[t] = t < a.T ? ld64(y + (size_t)t * g.Mo) : 0ull;
          mbar_wait(&sm.af[j], (seg >> 1) & 1);
          tc_after();
          if (et == 0) stamp(a, 40 + s);
          float v[TM];
          const uint32_t ta = tm + ((uint32_t)(qd * 32) << 16) + j * 64;
#pragma unroll
          for (int t = 0; t < TM; t++) v[t] = 0.0f;
#pragma unroll
          for (int p = 0; p < 4; p++)
#pragma unroll
            for (int h = 0; h < 2; h++) {
              float w[8];
              tc_ld8(ta + p * 16 + h * 8, w);
#pragma unroll
              for (int e = 0; e < 8; e++) v[h * 8 + e] += w[e] * pi[p * 16 + h * 8 + e];
            }
          tc_before();
          mbar_arrive(&sm.ae[j]);
          if (et == 0) stamp(a, 52 + s);
          if (!hf) {
#pragma unroll
            for (int t = 0; t < TM; t++)
              if (t < a.T) sum_add(y + (size_t)t * g.Mo, v[t] * ws);
            continue;
          }
          // gate_up's tile: the other parts (long done), bf16 outputs, silu(gate) x up -> down's operand
          if (npt > 1) {
            for (;;) {
              uint32_t bad = 0;
#pragma unroll
              for (int t = 0; t < TM; t++)
                if (t < a.T) bad |= ((uint32_t)o[t] ^ (npt - 1)) & 255u;
              if (!bad) break;
              __nanosleep(100);
#pragma unroll
              for (int t = 0; t < TM; t++)
                if (t < a.T) o[t] = ld64(y + (size_t)t * g.Mo);
            }
#pragma unroll
            for (int t = 0; t < TM; t++)
              if (t < a.T) __stcg(reinterpret_cast<unsigned long long*>(y + (size_t)t * g.Mo), 0ull);
          }
#pragma unroll
          for (int t = 0; t < TM; t++) v[t] = v[t] * ws + (npt > 1 && t < a.T ? sum_val(o[t]) : 0.0f);
          bar_sync(5, 128);  // (the last tile's are read)
          if (row >= 64)
#pragma unroll
            for (int t = 0; t < TM; t++) sm.xs[t * 64 + row - 64] = __float2bfloat16_rn(v[t]);
          bar_sync(5, 128);
          if (row < 64) {
#pragma unroll
            for (int t = 0; t < TM; t++) {
              const float gt = __bfloat162float(__float2bfloat16_rn(v[t])), ut = __bfloat162float(sm.xs[t * 64 + row]);
              sm.xs[t * 64 + row] = __float2bfloat16_rn(gt * rcpa(1.0f + __expf(-gt)) * ut);
            }
            bar_sync(6, 64);
            const int tt = et >> 2, b = et & 3;
            float am = 0.0f;
            if (tt < a.T) {
              const uint4* p = reinterpret_cast<const uint4*>(sm.xs + tt * 64 + b * 16);
              const uint4 h0 = p[0], h1 = p[1];
              const uint32_t hw[8] = {h0.x, h0.y, h0.z, h0.w, h1.x, h1.y, h1.z, h1.w};
              float x[16];
#pragma unroll
              for (int k = 0; k < 8; k++) {
                const float2 f2 = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(&hw[k]));
                x[2 * k] = f2.x, x[2 * k + 1] = f2.y;
              }
#pragma unroll
              for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
              pieces1(x, pi[64], tile * 4 + b, tt, a.bd);
              fence_pa();
            }
            am = warp_max(am);
            if (lane == 0) atomicMax(reinterpret_cast<unsigned*>(L.gm), __float_as_uint(am));
            bar_sync(6, 64);
            if (et == 0) signal(a.cnt + CS * (C_D + (tile >> 2)), 2);
          }
        }
      }
      if ((ty == GO || ty == GD || ty == GKM || ty == GKA) && et == 0) {
        const int cc = ty == GO ? C_GO : ty == GD ? C_GD : ty == GKM ? C_GKM : C_GKA;
        red_add(a.cnt + CS * cc, g.n);
      }
      if (et == 0) stamp(a, 25 + s);
    }
  }
  tc_before();
  __syncthreads();
  tc_after();
  if (warp == 2) tc_free(tm, 256);
  if (th == 0) stamp(a, 37);
  if (th == 0 && atomicAdd(a.cnt + CS * C_DONE, 1u) == (uint32_t)nc - 1)
    for (int i = 0; i < NCNT; i++) a.cnt[CS * i] = 0;
}
}  // namespace

extern "C" int gld_sizes(int* o) {
  o[0] = sizeof(Args), o[1] = sizeof(Lay), o[2] = NCNT * CS, o[3] = SMEM, o[4] = B64, o[5] = NSV, o[6] = att::NCH, o[7] = att::GRID;
  return 0;
}
extern "C" int gld_run(const void* args, int nc, void* stream) {
  static const cudaError_t set = cudaFuncSetAttribute(gld, cudaFuncAttributeMaxDynamicSharedMemorySize, SMEM);
  if (set) return (int)set;
  cudaLaunchConfig_t c = {};
  cudaLaunchAttribute at[1];
  c.gridDim = dim3(nc), c.blockDim = dim3(512), c.dynamicSmemBytes = SMEM, c.stream = (cudaStream_t)stream;
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization, at[0].val.programmaticStreamSerializationAllowed = GLD_PDL;
  c.attrs = at, c.numAttrs = 1;
  if (const cudaError_t e = cudaLaunchKernelEx(&c, gld, *reinterpret_cast<const Args*>(args))) return (int)e;
  return (int)cudaGetLastError();
}
