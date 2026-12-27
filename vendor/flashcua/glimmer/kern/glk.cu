// Muse Glimmer 1.5 decode, T <= 16 tokens of one request: one launch runs a list of steps (Args::ops) with one CTA per SM, from the
// attention output of layer l to the attention inputs of layer l + 1 (or from the embeddings to layer 0's). Attention itself is not here.
//
// Every product runs on the tensor cores as NVFP4 x NVFP4 (tcgen05 kind::mxf4nvf4, block 16), M = 128 weight rows per tile, K = 256 per
// stage: the MLP's activations are NVFP4 with static scales (N = 16 columns, one per token); a bf16 activation is the sum of 4 NVFP4
// pieces, each with its own global scale (N = 64 columns: piece * 16 + token), which is exact to ~1e-4 (bf16 rounding is ~2e-3).
//
// Two kinds of SMs. The streaming SMs (CTAs NSV ..) run the products: a product's (tile, stage) units are split evenly over them in
// tile-major order; their partial sums are self-validating 64-bit words (integer sums that carry their number of parts) added to global
// memory. No memory fence runs on them: a fence waits for the SM's own bulk copies in flight (~2 us under load). The service SMs (CTAs
// 0 .. NSV - 1) stream nothing: they run the per-token steps (norms, residual, the pieces; on CTA t, which keeps token t's residual in shared
// memory) and finish the tiles of gate_up (silu x up -> the down projection's operand) and qkvg (q / k norms, rope, KV cache, output gate),
// and publish each operand with a release after its stores.
//
// Streaming SM warps: 0 weight stream (runs ahead through every product of the launch), 1 operand stream, 2 tensor core issue, 4-7
// epilogue (tensor memory lanes). Service SM warps: 0-12 the per-token steps (thread i: features 16 i .. 16 i + 15), each warp a tile to
// finish on its own.
#include "dev.cuh"
using namespace q4;

#ifndef GLK_INFL
#define GLK_INFL 4  // weight stages in flight per SM: more only makes the memory system's queues (and every round trip) longer
#endif
#ifndef GLK_NS
#define GLK_NS 8
#endif
#ifndef GLK_NSV
#define GLK_NSV 16
#endif
#ifndef GLK_FW
#define GLK_FW 0  // the weight stream starts down's weights once this CTA's gate_up tiles are finished (their loads and fence: an idle queue)
#endif
#ifndef GLK_FGW
#define GLK_FGW 1  // gate_up's finish watches the last word before its loads (0: loads at once, again if a word is short)
#endif
#ifndef GLK_PDL
#define GLK_PDL 1  // launched as a programmatic dependent: the weight stream starts while the kernel before finishes
#endif
namespace {
constexpr int H = 6656, FF = 19968, NH = 32, NKV = 2, HD = 128, QD = NH * HD, QKVG = 2 * QD + 2 * NKV * HD;
constexpr int TM = 16, NS = GLK_NS, NSV = GLK_NSV;
constexpr int SA = 16384 + 2048, B16 = 2 * 1024 + 2048, B64 = 8 * 1024 + 2048, STAGE = SA + B64;  // a stage: weights, then the B slice
// streaming SMs: the ring; service SMs: a row of sums as it lands, token t's residual (bf16), a row of bf16
constexpr int LAND = H * 8, SMEM = NS * STAGE > LAND + 4 * H ? NS * STAGE : LAND + 4 * H;
static_assert(SMEM <= 227 * 1024 - 1024, "shared memory");
enum Type : int { N0, QO, GO, N1, GU, GD, N2, GQ };
enum : int { C_QO, C_N1, C_N2, C_DONE, C_GO, C_GD, C_D = 8, C_AG = C_D + FF / 256, C_AT = C_AG + 8, NCNT = C_AT + 1 };
#ifndef GLK_CS
#define GLK_CS 32
#endif
constexpr int CS = GLK_CS;  // (u32) the counters' stride: a line each (pollers of one would queue behind the writers of another)
typedef unsigned long long u64;

struct Lay {
  const uint8_t *wo, *wgu, *wd, *wq;    // packed NVFP4 stages [M / 128][K / 256][SA]; gate_up's tiles: 64 gate rows, then the same 64 up rows
  const float *so, *sgu, *sd, *sq;      // per output row: the weights' global scale (x the activation's, for the MLP)
  const bf16 *npa, *npf, *npo, *nin;    // norm weights w (x (1 + w)): after attention, before / after the MLP, before attention
  bf16 *kc, *vc, *aux;                  // the layer's KV cache; a copy of its output (or null)
  float gu_gs, d_gs;                    // the MLP activations' static scales (1 / input scale)
  int rope;
};
struct Args {
  Lay lay[2];                           // the launch's layer l and l + 1 (step layers are 0 / 1)
  int nops, T;
  int ops[8][3];                        // type, layer, last (N2: the final norm follows)
  const bf16 *attn, *emb;               // [T][QD] attention output; [T][H] embeddings (N0)
  float* gate;                          // [T][QD] the output gate before the sigmoid (GQ -> QO)
  bf16 *h, *out, *q;                    // [T][H] residual stream; [T][H] the final norm's output; [T][QD] queries
  const float* fnorm;                   // the final norm's w (x w, not x (1 + w))
  const float *qn, *kn, *cs;            // q / k norm weights [HD]; rope [pos][cos 64 | sin 64]
  const int64_t *pos, *slot;            // [T]
  int64_t kv_sb, kv_sp, kv_sh;          // KV cache strides (elements): block, position, head
  int kv_bs;
  float eps, peps;                      // the pre-norms' (and q / k norms') epsilon; the post-norms'
  u64 *yo, *yg, *yd, *yq;               // sums [16][M] (zero between uses)
  float* pinv;                          // the pieces' 1 / scale [2][4][16]
  uint8_t *bo, *bgu, *bd, *bq;          // B operands [K / 256][B16 or B64]
  uint32_t* cnt;                        // [NCNT], zero between launches
  u64* prof;                            // (or null) global timer: [CTA][40]: 0 start; per step s, 1 + 4 s: operand ready, products issued,
                                        // sums out (streaming SMs), step done (service SMs); [nc][40 ..]: service SM details
  struct {                              // (kv null: none) the last layer's sliding-window attention, first (16 tokens of one request)
    const bf16* kv;                     // its cache (K | V rows; Args' kv strides)
    const int *bt, *seq;                // the request's block table and length (the 16 new tokens included)
    int wl;                             // key j visible to position p when p - wl <= j <= p
    float scale;                        // softmax scale x log2(e)
    float* part;                        // [8 groups][chunks][64 rows][HD] the CTAs' partial outputs
    float2* ml;                         // [8][chunks][64] their (max, sum)
  } at;
};
#ifndef GLK_HF
#define GLK_HF 1  // gate_up's tiles finished by the epilogue that holds their first unit (the other parts are long done): its part not through the sums
#endif
#ifndef GLK_RU
#define GLK_RU 2  // gate_up's rounds: its tiles in groups (whole slices of down's operand), each CTA a range of every group in turn
#endif
#ifndef GLK_RD
#define GLK_RD 2  // down's rounds: its K slices in the same groups: every CTA starts on the slices gate_up finished first
#endif
struct Gm {
  const uint8_t* w;
  const float* ws;
  const uint8_t* b;
  u64* y;
  int M, K, N, KS, U, bsz, R, split, n;  // R rounds: of tiles (split 0) or of K slices (split 1); n: this CTA's units
};
struct Rd {  // a round: tiles t0 .. t0 + nt - 1 x K slices k0 .. k0 + ks - 1, tile-major (v); this CTA's units v0 .. v1 - 1
  int t0, nt, k0, ks, v0, v1;
};
DI bool is_gemm(int t) { return t == GO || t == GU || t == GD || t == GQ; }
DI Gm gemm0(const Args& a, int type, const Lay& L) {
  Gm g;
  if (type == GO) g = Gm{L.wo, L.so, a.bo, a.yo, H, QD, 64};
  else if (type == GU) g = Gm{L.wgu, L.sgu, a.bgu, a.yg, 2 * FF, H, 16};
  else if (type == GD) g = Gm{L.wd, L.sd, a.bd, a.yd, H, FF, 16};
  else g = Gm{L.wq, L.sq, a.bq, a.yq, QKVG, H, 64};
  g.KS = g.K / 256, g.bsz = g.N == 64 ? B64 : B16, g.U = g.M / 128 * g.KS;
  g.R = type == GU ? GLK_RU : type == GD ? GLK_RD : 1, g.split = type == GD, g.n = 0;
  return g;
}
#ifndef GLK_RS
#define GLK_RS 58  // (2 rounds) down's operand slices in the first (0: half): the last round small, its weights in the ring when its operand is there
#endif
DI int rbd(int r, int R, int n) { return r == 0 ? 0 : r == R ? n : R == 2 && GLK_RS > 0 ? GLK_RS : n * r / R; }  // round r's first slice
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
// (c, nc: the streaming CTA's index and count) the CTA that holds unit u; the parts of a tile's sums (the CTAs that hold some of its units)
DI int cta_of(int u, int U, int nc) { return ((u + 1) * nc + U - 1) / U - 1; }
DI uint32_t parts(const Gm& g, int tile, int nc) {  // (a part per round's run of a tile's units on a CTA)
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
  DI void next(uint32_t size = NS) { n++; if (++i == size) i = 0, ph ^= 1; }
};
struct Sm {
  alignas(8) uint64_t fa[NS], fb[NS], empty[NS], af[2], ae[2];  // a stage's weights / operand landed, consumed; an accumulator full, empty
  alignas(8) uint64_t pib, fdone, atd, atr;  // (atd: the attention's borrowed ring stages free; atr: its first rows in)      // the pieces' scales in pi (a phase per product of 64 columns); this CTA's gate_up tiles finished
  alignas(8) uint64_t tqf[8], tqe[8];   // the workers' mailboxes (warp 8 + w: gate_up's tiles handed j = w, w + 8, ...; -1 ends a product)
  int tq[8];
  uint8_t pt[2][H / 128];               // the parts of o's / down's tiles' sums
  alignas(16) bf16 xs[16 * 64];         // (GLK_HF) a gate_up tile's up, then silu(gate) x up: [token][feature]
  uint32_t tmem;
  float red[16], pi[64];
};

DI void stamp(const Args& a, int k) {
  if (a.prof) {
    u64 t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    a.prof[blockIdx.x * 40 + k] = t;
  }
}
DI void stamp2(const Args& a, int k) {  // worker details: a.prof[nc * 40 + CTA * 32 + k]
  if (a.prof && k < 64) {
    u64 t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    a.prof[gridDim.x * 40 + blockIdx.x * 64 + k] = t;
  }
}
DI bool has(const Args& a, int type) {  // (a producer outside the launch ran before it)
  for (int s = 0; s < a.nops; s++)
    if (a.ops[s][0] == type) return true;
  return false;
}
#ifndef GLK_DBG_NOBREAK
#define GLK_DBG_NOBREAK 0
#endif
#ifdef GLK_DBG  // (a long spin is shown live in host memory; one that lasts seconds is noted, then given up)
__device__ unsigned g_dbg[64];
__device__ unsigned* g_live;  // [CTA][16 warps]: site << 20 | extra, while spinning
DI bool guard(uint32_t& it, int site, uint32_t extra) {
  if ((++it & 0x3fffu) == 0 && g_live) {  // (site, extra; the time in ~ms: the latest are the spins still going)
    u64 t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    asm volatile("st.relaxed.sys.global.v2.u32 [%0], {%1, %2};" ::"l"(g_live + 2 * (blockIdx.x * 16 + (threadIdx.x >> 5))), "r"((site << 20) | (extra & 0xfffffu)),
                 "r"((uint32_t)(t >> 20)) : "memory");
  }
  if (it < (1u << 23) || GLK_DBG_NOBREAK) return false;
  const unsigned k = atomicAdd(&g_dbg[0], 1u);
  if (k < 15) g_dbg[1 + 4 * k] = site, g_dbg[2 + 4 * k] = blockIdx.x, g_dbg[3 + 4 * k] = threadIdx.x, g_dbg[4 + 4 * k] = extra;
  return true;
}
#define GUARD(site, extra) if (guard(_it, site, extra)) break
DI void mark(int site, uint32_t extra) {  // (where a warp is, whether it spins or not)
  if (g_live && (threadIdx.x & 31) == 0) {
    u64 t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    asm volatile("st.relaxed.sys.global.v2.u32 [%0], {%1, %2};" ::"l"(g_live + 2 * (blockIdx.x * 16 + (threadIdx.x >> 5))), "r"((site << 20) | (extra & 0xfffffu)),
                 "r"((uint32_t)(t >> 20)) : "memory");
  }
}
#else
#define GUARD(site, extra)
DI void mark(int, uint32_t) {}
#endif
DI void mw(uint64_t* b, uint32_t ph, int site) {
#ifdef GLK_DBG
  for (uint32_t _it = 0; !mbar_test(b, ph);) { GUARD(site, ph); }
#else
  mbar_wait(b, ph);
#endif
}
DI uint32_t ld_acq(const uint32_t* p) {
  uint32_t v;
  asm volatile("ld.acquire.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI void watch(const uint32_t* p, uint32_t v) {  // (a hint: what it counts is checked by its readers)
  for (uint32_t _it = 0; (int)(ld_relaxed(p) - v) < 0;) { GUARD(1, ld_relaxed(p)); __nanosleep(64); }
}
DI void watch64(const u64* p, uint32_t parts) {
  for (uint32_t _it = 0; ((uint32_t)ld64(p) ^ parts) & 255u;) { GUARD(2, (uint32_t)ld64(p)); __nanosleep(64); }
}
#ifndef GLK_PNS
#define GLK_PNS 20  // (ns) between two polls of a counter by the streaming SMs
#endif
DI void wait_ge(const uint32_t* p, uint32_t v) {
  for (uint32_t _it = 0; (int)(ld_acq(p) - v) < 0;) { GUARD(3, ld_acq(p)); __nanosleep(GLK_PNS); }
}
DI void fence_pa() { asm volatile("fence.proxy.async.global;" ::: "memory"); }
DI void mark(int site, uint32_t extra);
DI void after_prev() {  // (the kernel before is done and its writes visible: everything but the weight stream waits for it)
  mark(50, 0);
  if (GLK_PDL) asm volatile("griddepcontrol.wait;" ::: "memory");
  mark(51, 0);
}
DI void signal(uint32_t* p, uint32_t v) {  // (after a barrier of the threads whose writes it publishes: release is cumulative)
  asm volatile("red.release.gpu.global.add.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory");
}
DI void red_add(uint32_t* p, uint32_t v) { asm volatile("red.relaxed.gpu.global.add.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory"); }
DI uint32_t atom_add(uint32_t* p, uint32_t v) {
  uint32_t o;
  asm volatile("atom.relaxed.gpu.global.add.u32 %0, [%1], %2;" : "=r"(o) : "l"(p), "r"(v) : "memory");
  return o;
}
DI void prefetch(const void* p, uint32_t bytes) { asm volatile("cp.async.bulk.prefetch.L2.global [%0], %1;" ::"l"(p), "r"(bytes) : "memory"); }
// (64-bit conversions between integers and floats run on a slow path: thousands of them took microseconds; these use 32-bit ones)
DI u64 fix28(float v) {  // round(v 2^28) as a 64-bit integer
  const float a = fabsf(v) * 268435456.0f;
  const uint32_t hi = __float2uint_rz(a * 2.3283064365386963e-10f);  // a / 2^32
  const uint32_t lo = __float2uint_rn(a - (float)hi * 4294967296.0f);  // (exact: a's low bits)
  const u64 m = ((u64)hi << 32) + lo;
  return v < 0.0f ? (u64)0 - m : m;
}
DI void sum_add(u64* p, float v) {  // one part of a self-validating sum
  asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p), "l"((fix28(v) << 8) + 1ull) : "memory");
}
DI void rb2(float& a, float& b) {  // a, b rounded to bf16 (one cvt for both: a single value's cvt issues at 16 per clock per SM)
  const __nv_bfloat162 h = __floats2bfloat162_rn(a, b);
  a = __low2float(h), b = __high2float(h);
}
DI float rcpa(float x) { float r; asm("rcp.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }  // (rcp.rn: 5 per clock per SM)
DI float rbi(float x) {  // x rounded to bf16 (nearest even) with integer ops (conversions issue at a quarter of the rate)
  const uint32_t u = __float_as_uint(x);
  return __uint_as_float((u + 0x7FFFu + ((u >> 16) & 1u)) & 0xFFFF0000u);
}
#ifndef GLK_SV
#define GLK_SV 0  // a sum's value: 0 two int -> float cvts, 1 float ops only (|value| < 2^18; bits below 2^-27 dropped)
#endif
DI float sum_val(u64 v) {  // ((long long)v >> 8) 2^-28, from 32-bit halves (the compiler turns a 64-bit shift's half back into a 64-bit cvt)
  const uint32_t l = (uint32_t)v, h = (uint32_t)(v >> 32);
  if (GLK_SV == 1) {  // bits 9 .. 31 (x 2^-27) and the signed high word (x 2^-4), each exact as a float plus a constant
    const float fl = __uint_as_float(0x4B000000u | (l >> 9)) - 8388608.0f, fh = __uint_as_float(0x4B400000u + h) - 12582912.0f;
    return __fmaf_rn(fh, 0.0625f, fl * 7.450580596923828e-09f);
  }
  float fh, fl;
  asm("cvt.rn.f32.s32 %0, %1;" : "=f"(fh) : "r"((int)h >> 8));
  asm("cvt.rn.f32.u32 %0, %1;" : "=f"(fl) : "r"(__funnelshift_r(l, h, 8)));
  return __fmaf_rn(fh, 4294967296.0f, fl) * (1.0f / 268435456.0f);
}
#ifndef GLK_LDV
#define GLK_LDV 1  // how the sums are read: 0 ld.relaxed.gpu, 1 ld.global.cg (weak: the words validate themselves), 2 ld.volatile
#endif
DI ulonglong2 ld64x2(const u64* p) {
  ulonglong2 v;
  if (GLK_LDV == 0) asm volatile("ld.relaxed.gpu.global.v2.u64 {%0, %1}, [%2];" : "=l"(v.x), "=l"(v.y) : "l"(p) : "memory");
  else if (GLK_LDV == 1) asm volatile("ld.global.cg.v2.u64 {%0, %1}, [%2];" : "=l"(v.x), "=l"(v.y) : "l"(p) : "memory");
  else asm volatile("ld.volatile.global.v2.u64 {%0, %1}, [%2];" : "=l"(v.x), "=l"(v.y) : "l"(p) : "memory");
  return v;
}
// N consecutive sums (16-byte aligned) once they have `parts` parts, as bf16 (the product's output); then zero. Called once a watcher has
// seen the sums complete (a counter, or the last word written): hundreds of threads polling words starve the SM's own epilogue.
__device__ int g_retry[4];
template <int N>
DI void take(u64* p, uint32_t parts, float (&x)[N]) {
  ulonglong2 v[N / 2];
  for (uint32_t _it = 0;;) {
    GUARD(8, 0);
    uint32_t bad = 0;
#pragma unroll
    for (int k = 0; k < N / 2; k++) v[k] = ld64x2(p + 2 * k), bad |= (((uint32_t)v[k].x ^ parts) | ((uint32_t)v[k].y ^ parts)) & 255u;
    if (!bad) break;
    atomicAdd(&g_retry[0], 1);
    __nanosleep(200);
  }
#pragma unroll
  for (int k = 0; k < N / 2; k++) {
    x[2 * k] = sum_val(v[k].x), x[2 * k + 1] = sum_val(v[k].y);
    rb2(x[2 * k], x[2 * k + 1]);
    __stcg(reinterpret_cast<ulonglong2*>(p) + k, make_ulonglong2(0ull, 0ull));
  }
}
DI float e4m3f(uint32_t c) { const uint8_t b = (uint8_t)c; return float(*reinterpret_cast<const __nv_fp8_e4m3*>(&b)); }
DI float2 e2m1x2f(uint32_t byte) {  // (low nibble, high nibble)
  uint32_t h;
  asm("{\n .reg .b8 b;\n cvt.u8.u32 b, %1;\n cvt.rn.f16x2.e2m1x2 %0, b;\n}" : "=r"(h) : "r"(byte));
  return __half22float2(*reinterpret_cast<const __half2*>(&h));
}
// 16 values of row n of a B operand at block bl (0 .. 15) of a stage with `cols` rows: e2m1 codes and their e4m3 scale
DI void bput(uint8_t* st, int cols, int n, int bl, uint32_t w0, uint32_t w1, uint32_t c8) {
#ifdef GLK_NOBPUT
  if (w0 != 0x12345678u) return;  // (timing experiment: no stores)
#endif
#ifdef GLK_BX
  *reinterpret_cast<uint2*>(st + n * 128 + bl * 8) = make_uint2(w0, w1);  // (timing experiment: whole lines / sectors per token)
  *reinterpret_cast<uint16_t*>(st + cols * 128 + n * 32 + bl * 2) = (uint16_t)c8;
#else
  *reinterpret_cast<uint2*>(st + (n >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (n & 7) * 16 + (bl & 1) * 8) = make_uint2(w0, w1);
  st[cols * 128 + (bl >> 2) * 512 + (n & 31) * 16 + (n >> 5) * 4 + (bl & 3)] = (uint8_t)c8;
#endif
}
// e2m1 codes of x * inv; the values they stand for (x inv), when DQ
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
// NVFP4 with a static scale gs (as vLLM's quantization: e4m3 scale rounded to nearest)
DI void nv16(const float (&x)[16], float gs, uint8_t* st, int n, int bl) {
  float am = 0.0f;
#pragma unroll
  for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
  const uint32_t c8 = f8code(gs * (am * rcpa(6.0f)));  // (vLLM's arithmetic: its approximate reciprocals, in its order)
  const float sc = e4m3f(c8), inv = sc != 0.0f ? rcpa(sc * rcpa(gs)) : 0.0f;
  uint32_t w0, w1;
  float dq[16];
  codes<false>(x, inv, w0, w1, dq);
  bput(st, 16, n, bl, w0, w1, c8);
}

// ------------------------------------------------------------------------------------------------ service SMs: the token group (warps 0-12)
// The per-token steps run on warps 0-12 of service CTA t (416 threads): thread i has the block of 16 features i of a row of H (H / 16).
constexpr int TW0 = 0, NT = H / 16;
static_assert(NT % 32 == 0 && NT <= 512, "the token group");
DI int tix() { return (int)threadIdx.x - 32 * TW0; }
DI void tbar() { bar_sync(3, NT); }
DI float bred(float v, float* s, bool mx) {
  v = mx ? warp_max(fabsf(v)) : warp_sum(v);
  const int w = (threadIdx.x >> 5) - TW0;
  tbar();
  if ((threadIdx.x & 31) == 0) s[w] = v;
  tbar();
  float r = s[0];
#pragma unroll
  for (int i = 1; i < NT / 32; i++) r = mx ? fmaxf(r, s[i]) : r + s[i];
  return r;
}
#ifndef GLK_RB
#define GLK_RB 2  // bf16 rounding of the token steps: 0 cvt each, 1 integer ops, 2 cvt pairs
#endif
#ifndef GLK_PC
#define GLK_PC 2  // pieces: 0 as first written, 1 the e2m1 grid's rounding with float ops (no decode), 2 cvt decode, no divisions
#endif
template <int N>
DI void rbn(float* x) {
  if (GLK_RB == 1) {
#pragma unroll
    for (int k = 0; k < N; k++) x[k] = rbi(x[k]);
  } else if (GLK_RB == 2) {
#pragma unroll
    for (int k = 0; k < N; k += 2) {
      const __nv_bfloat162 h = __floats2bfloat162_rn(x[k], x[k + 1]);
      x[k] = __low2float(h), x[k + 1] = __high2float(h);
    }
  } else {
#pragma unroll
    for (int k = 0; k < N; k++) x[k] = rb(x[k]);
  }
}
// v (|v| <= 6) rounded to the e2m1 grid (0, .5, 1, 1.5, 2, 3, 4, 6; nearest, ties to the even code) as cvt.rn.e2m1x2 does, with float ops:
// the grid's step is .5 below 2, 1 below 4, 2 above; adding then taking away 1.5 2^23 step rounds to a multiple of the step, ties to even
DI float e2m1r(float v) {
  const float M = fmaxf(__uint_as_float(__float_as_uint(v) & 0x7F800000u), 1.0f) * 6291456.0f;
  return __fsub_rn(__fadd_rn(v, M), M);
}
// block i (of 16 features) of token t's bf16 activation as 4 NVFP4 pieces into B, the first piece's scale gs (as pieces' GLK_PC 2)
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
    bput(B + (i >> 4) * B64, 64, p * 16 + t, i & 15, w0, w1, c8);
  }
}
// a bf16 activation as 4 NVFP4 pieces into B (cols 64: piece p, token t -> p * 16 + t); their 1 / scale to pinv[p * 16 + t]. on: thread i
// has a block (block i)
DI void pieces(float (&x)[16], bool on, int i, int t, uint8_t* B, float* pinv, float* red) {
  float am = 0.0f;
  if (on)
#pragma unroll
    for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
  am = bred(am, red, true);
  float gs = am > 0.0f ? 64.0f * 6.0f / am : 1.0f;
  if (GLK_PC == 2) {
    float pg = 1.0f / gs;  // (the epilogue's scale of piece p: 1 / gs_p)
#pragma unroll
    for (int p = 0; p < 4; p++, gs *= 8.0f, pg *= 0.125f) {
      if (on) {
        float bm = 0.0f;
#pragma unroll
        for (int k = 0; k < 16; k++) bm = fmaxf(bm, fabsf(x[k]));
        const float s = bm * gs * (1.0f / 6.0f);
        uint32_t c8 = f8code(s);
        float sc = e4m3f(c8);
        if (sc < s && c8 < 0x7Eu) c8++, sc = e4m3f(c8);  // rounded up: no code saturates, the rest stays below a scale
        const float inv = sc > 0.0f ? gs * rcpa(sc) : 0.0f, back = sc * pg;  // (the codes stand for what they decode to: inv may be off)
        uint32_t w0, w1;
        float dq[16];
        if (p < 3) {
          codes<true>(x, inv, w0, w1, dq);
#pragma unroll
          for (int k = 0; k < 16; k++) x[k] = __fmaf_rn(-dq[k], back, x[k]);
        } else codes<false>(x, inv, w0, w1, dq);
        bput(B + (i >> 4) * B64, 64, p * 16 + t, i & 15, w0, w1, c8);
      }
      if (i == 0) pinv[p * 16 + t] = pg;
    }
    return;
  }
  if (GLK_PC == 1) {
    float pg = 1.0f / gs;  // (the epilogue's scale of piece p: 1 / gs_p)
#pragma unroll
    for (int p = 0; p < 4; p++, gs *= 8.0f, pg *= 0.125f) {
      if (on) {
        float bm = 0.0f;
#pragma unroll
        for (int k = 0; k < 16; k++) bm = fmaxf(bm, fabsf(x[k]));
        const float s = bm * gs * (1.0f / 6.0f);
        uint32_t c8 = f8code(s);
        float sc = e4m3f(c8);
        if (sc < s && c8 < 0x7Eu) c8++, sc = e4m3f(c8);
        const float inv = sc > 0.0f ? gs * __frcp_rn(sc) : 0.0f, back = sc * pg;
        float v[16];
#pragma unroll
        for (int k = 0; k < 16; k++) v[k] = fminf(fmaxf(x[k] * inv, -6.0f), 6.0f);
        uint32_t w0 = 0, w1 = 0;
#pragma unroll
        for (int q = 0; q < 4; q++) w0 |= fp4x2(v[2 * q], v[2 * q + 1]) << (8 * q), w1 |= fp4x2(v[8 + 2 * q], v[9 + 2 * q]) << (8 * q);
        if (p < 3)
#pragma unroll
          for (int k = 0; k < 16; k++) x[k] = __fmaf_rn(-e2m1r(v[k]), back, x[k]);
        bput(B + (i >> 4) * B64, 64, p * 16 + t, i & 15, w0, w1, c8);
      }
      if (i == 0) pinv[p * 16 + t] = pg;
    }
    return;
  }
#pragma unroll 1
  for (int p = 0; p < 4; p++, gs *= 8.0f) {
    if (on) {
      float bm = 0.0f;
#pragma unroll
      for (int k = 0; k < 16; k++) bm = fmaxf(bm, fabsf(x[k]));
      const float s = bm * gs * (1.0f / 6.0f);
      uint32_t c8 = f8code(s);
      float sc = e4m3f(c8);
      if (sc < s && c8 < 0x7Eu) c8++, sc = e4m3f(c8);  // rounded up: no code saturates, the rest stays below a scale
      const float inv = sc > 0.0f ? gs / sc : 0.0f, back = sc / gs;
      uint32_t w0, w1;
      float dq[16];
      codes<true>(x, inv, w0, w1, dq);
#pragma unroll
      for (int k = 0; k < 16; k++) x[k] -= dq[k] * back;
      bput(B + (i >> 4) * B64, 64, p * 16 + t, i & 15, w0, w1, c8);
    }
    if (i == 0) pinv[p * 16 + t] = 1.0f / gs;
  }
}
// a norm's weights for this thread's block (loaded before the values they scale are there)
typedef uint4 NW[2];
DI void ldw(const bf16* w, int i, NW& o) {
  o[0] = __ldg(reinterpret_cast<const uint4*>(w + i * 16)), o[1] = __ldg(reinterpret_cast<const uint4*>(w + i * 16 + 8));
}
// x <- bf16(rmsnorm(x) * (1 + w))
DI void norm(float (&x)[16], const NW& w, float eps, float* red) {
  float ss = 0.0f;
#pragma unroll
  for (int k = 0; k < 16; k++) ss += x[k] * x[k];
  const float r = rsqrtf(bred(ss, red, false) * (1.0f / H) + eps);
  const V8 a = *reinterpret_cast<const V8*>(&w[0]), b = *reinterpret_cast<const V8*>(&w[1]);
#pragma unroll
  for (int k = 0; k < 8; k++) x[k] = x[k] * r * (1.0f + f(a.v[k])), x[8 + k] = x[8 + k] * r * (1.0f + f(b.v[k]));
  rbn<16>(x);
}
// x <- bf16(rmsnorm(x) * w), w: the thread's 16 float32 weights
DI void normf(float (&x)[16], const float* w, float eps, float* red) {
  float ss = 0.0f;
#pragma unroll
  for (int k = 0; k < 16; k++) ss += x[k] * x[k];
  const float r = rsqrtf(bred(ss, red, false) * (1.0f / H) + eps);
#pragma unroll
  for (int k = 0; k < 16; k += 4) {
    const float4 v = __ldg(reinterpret_cast<const float4*>(w + k));
    x[k] = x[k] * r * v.x, x[k + 1] = x[k + 1] * r * v.y, x[k + 2] = x[k + 2] * r * v.z, x[k + 3] = x[k + 3] * r * v.w;
  }
  rbn<16>(x);
}
DI void ldrow(const bf16* p, int i, float (&x)[16]) {
  const V8 a = ld8(p + i * 16), b = ld8(p + i * 16 + 8);
#pragma unroll
  for (int k = 0; k < 8; k++) x[k] = f(a.v[k]), x[8 + k] = f(b.v[k]);
}
DI void strow(bf16* p, int i, const float (&x)[16]) {
  V8 a, b;
#pragma unroll
  for (int k = 0; k < 8; k++) a.v[k] = __float2bfloat16(x[k]), b.v[k] = __float2bfloat16(x[8 + k]);
  st8(p + i * 16, a), st8(p + i * 16 + 8, b);
}
// token t's row of H sums (complete: a watcher has seen the counter) to x (the sums are zeroed later): copied (cp.async) to `land`; a word
// not complete yet is read again from global.
DI void take_row(u64* y, const uint8_t* pt, uint8_t* land, bf16* stg, int i, float (&x)[16]) {
  constexpr int NCH = H / 2 / NT;  // a thread's chunks: i + NT k (consecutive lanes, consecutive chunks: no bank conflicts)
  static_assert(NCH * NT * 2 == H, "chunks");
  const auto dst = [&](int ch) { return land + ch * 16; };
#pragma unroll
  for (int k = 0; k < NCH; k++) {
    const int ch = i + NT * k;
    asm volatile("cp.async.cg.shared.global [%0], [%1], 16;" ::"r"(sa(dst(ch))), "l"(y + 2 * ch) : "memory");
  }
  asm volatile("cp.async.wait_all;" ::: "memory");
#pragma unroll
  for (int k = 0; k < NCH; k++) {
    const int ch = i + NT * k;
    const uint32_t n = pt[ch >> 6];
    ulonglong2 v = *reinterpret_cast<const ulonglong2*>(dst(ch));
    if ((((uint32_t)v.x ^ n) | ((uint32_t)v.y ^ n)) & 255u) {
      atomicAdd(&g_retry[1], 1);
      uint32_t _it = 0;
      do { GUARD(4, ch); __nanosleep(100), v = ld64x2(y + 2 * ch); } while ((((uint32_t)v.x ^ n) | ((uint32_t)v.y ^ n)) & 255u);
    }
    reinterpret_cast<__nv_bfloat162*>(stg)[ch] = __floats2bfloat162_rn(sum_val(v.x), sum_val(v.y));
  }
  tbar();
  ldrow(stg, i, x);
}
DI void zero_row(u64* y, int i) {  // (after the hand-off: stores make every later release of this CTA wait for them)
#pragma unroll
  for (int k = 0; k < 8; k++) __stcg(reinterpret_cast<ulonglong2*>(y + i * 16) + k, make_ulonglong2(0ull, 0ull));
}
// the per-token steps of CTA t (the token group); hs: token t's residual
// ------------------------------------------------------------------------------------------------ the last layer's attention (gla.cu's)
// Sliding-window attention of the 16 tokens (the request's last positions), 32 query heads over 2 KV heads, on warps 4-15 of streaming
// CTAs 0 .. AGRID - 1, before their own work: a group of NCH CTAs takes HPC query heads of a KV head, its CTAs split the keys in use
// (KC each, KW per warp: one query head, mma.sync); the warps' partials combine in shared memory (ring stages AST .. NS - 1, which the
// weight stream fills once they are free), the CTAs' through global memory once the group's are all there. The K / V rows from before
// this step load before the launch before (which writes the step's rows) is done.
namespace att {
constexpr int KW = 48, HPC = 4, WPH = 3, AW = HPC * WPH, KC = WPH * KW, NCH = (2048 + 16 - 1 + KC - 1) / KC;
constexpr int NG = NKV * (NH / NKV / HPC), GRID = NG * NCH, ROWS = HPC * 16, RS = HD + 8, SKV = KC * 256, SM = 2 * SKV + AW * 16 * 8;
constexpr int AST = NS - (SM + STAGE - 1) / STAGE, KEYS = NCH * KC;
static_assert(AW == 12 && NG == 8 && (WPH - 1) * ROWS * RS * 4 <= 2 * SKV && KC * 16 % (AW * 32) == 0 && (ROWS + NCH - 1) / NCH * 64 <= AW * 32 && AST > 0,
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
#ifndef GLK_ATQ
#define GLK_ATQ 0  // the CTAs' partials (bf16, normalized) combined by o_proj's operand step (else by the group's CTAs, then the output)
#endif
#ifndef GLK_ATB
#define GLK_ATB 1  // the attention's CTAs write o_proj's operand (sigmoid(gate) x attention as pieces, with a static first scale GLK_ATGS)
#endif
#ifndef GLK_ATGS
#define GLK_ATGS 8.0f
#endif
#ifndef GLK_ATR
#define GLK_ATR 2  // the weight stream (of the attention's CTAs) starts: 1 once the attention's rows from before the step are in, 2 once it is done
#endif
#ifndef GLK_ATDL
#define GLK_ATDL 1  // the borrowed stages back to the weight stream at the attention's end (not once free): no bulk copies under its releases
#endif
DI bool has_att(const Args& a, int gn) { return a.at.kv != nullptr && a.T == 16 && gn >= att::GRID; }
DI void token_step(const Args& a, Sm& sm, bf16* hs, bf16* stg, uint8_t* land, int s, int t, int gn) {
  const int i = tix(), ty = a.ops[s][0];
  const Lay& L = a.lay[a.ops[s][1]];
  float x[16];
  if (ty == QO) {  // sigmoid(gate) x attention -> o_proj's operand (blocks: QD / 16 = 256)
    if (GLK_ATB && has_att(a, gn)) {  // (by the attention's CTAs; the barrier: token_init's shared writes before the next step's reads)
      tbar();
      return;
    }
    const bool on = i < QD / 16;
    if (has_att(a, gn)) {  // (written in this launch)
      if (i == 0) wait_ge(a.cnt + CS * C_AT, att::GRID), stamp2(a, 4 * s + 3);
      tbar();
    }
    if (on) {
      float av[16];  // the attention output (bf16 values)
      if (GLK_ATQ && has_att(a, gn)) {  // the chunks' normalized partials of (token t, head hh), features 16 (i % 8) ..
        using namespace att;
        const int hh = i >> 3, grp = hh / (NH / NKV) * (NH / NKV / HPC) + hh % (NH / NKV) / HPC, row = hh % HPC * 16 + t;
        const float2* ml = a.at.ml + (size_t)grp * NCH * ROWS + row;
        const bf16* pb = reinterpret_cast<const bf16*>(a.at.part) + ((size_t)grp * NCH * ROWS + row) * HD + (i & 7) * 16;
        float2 w[NCH];
        uint4 ov[NCH][2];
#pragma unroll
        for (int c = 0; c < NCH; c++) {
          w[c] = __ldcg(ml + c * ROWS);
          ov[c][0] = __ldcg(reinterpret_cast<const uint4*>(pb + (size_t)c * ROWS * HD)), ov[c][1] = __ldcg(reinterpret_cast<const uint4*>(pb + (size_t)c * ROWS * HD + 8));
        }
        float mx = -INFINITY, l = 0.0f;
#pragma unroll
        for (int c = 0; c < NCH; c++) mx = fmaxf(mx, w[c].y > 0.0f ? w[c].x : -INFINITY);
#pragma unroll
        for (int k = 0; k < 16; k++) av[k] = 0.0f;
#pragma unroll
        for (int c = 0; c < NCH; c++) {
          const float e = w[c].y > 0.0f ? exp2f(w[c].x - mx) * w[c].y : 0.0f;
          l += e;
          const uint32_t hw[8] = {ov[c][0].x, ov[c][0].y, ov[c][0].z, ov[c][0].w, ov[c][1].x, ov[c][1].y, ov[c][1].z, ov[c][1].w};
#pragma unroll
          for (int k = 0; k < 8; k++) {
            const float2 f2 = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(&hw[k]));
            av[2 * k] += e * f2.x, av[2 * k + 1] += e * f2.y;
          }
        }
        const float il = 1.0f / l;
#pragma unroll
        for (int k = 0; k < 16; k += 2) av[k] *= il, av[k + 1] *= il, rb2(av[k], av[k + 1]);
        uint32_t ow[8];  // (the output, for a reader after the launch)
#pragma unroll
        for (int k = 0; k < 8; k++) {
          const __nv_bfloat162 b2 = __floats2bfloat162_rn(av[2 * k], av[2 * k + 1]);
          ow[k] = *reinterpret_cast<const uint32_t*>(&b2);
        }
        uint4* op = reinterpret_cast<uint4*>(const_cast<bf16*>(a.attn) + t * QD + i * 16);
        op[0] = make_uint4(ow[0], ow[1], ow[2], ow[3]), op[1] = make_uint4(ow[4], ow[5], ow[6], ow[7]);
      } else {
        const uint4 u4 = __ldcg(reinterpret_cast<const uint4*>(a.attn + t * QD + i * 16)), v4 = __ldcg(reinterpret_cast<const uint4*>(a.attn + t * QD + i * 16 + 8));
        const V8 u = *reinterpret_cast<const V8*>(&u4), v = *reinterpret_cast<const V8*>(&v4);
#pragma unroll
        for (int k = 0; k < 8; k++) av[k] = f(u.v[k]), av[8 + k] = f(v.v[k]);
      }
      const float4* g4 = reinterpret_cast<const float4*>(a.gate + t * QD + i * 16);
#pragma unroll
      for (int k = 0; k < 4; k++) {
        const float4 g = __ldcg(g4 + k);
        const float gv[4] = {g.x, g.y, g.z, g.w};
#pragma unroll
        for (int e = 0; e < 4; e += 2) {
          const int q = 4 * k + e;
          float g0 = gv[e], g1 = gv[e + 1];
          rb2(g0, g1);
          float s0 = rcpa(1.0f + __expf(-g0)), s1 = rcpa(1.0f + __expf(-g1));
          rb2(s0, s1);
          x[q] = s0 * av[q], x[q + 1] = s1 * av[q + 1];
          rb2(x[q], x[q + 1]);
        }
      }
    }
    if (i == 0) stamp2(a, 4 * s);
    pieces(x, on, i, t, a.bo, a.pinv, sm.red);
    if (i == 0) stamp2(a, 4 * s + 1);
    fence_pa();
    tbar();
    if (i == 0) stamp2(a, 4 * s + 2);
    if (i == 0) signal(a.cnt + CS * C_QO, 1);
    return;
  }
  NW w1, w2;  // the step's two norms
  if (ty != N0) ldw(ty == N1 ? L.npa : L.npo, i, w1);
  ldw(ty == N1 ? L.npf : ty == N0 ? L.nin : a.ops[s][2] ? L.npo : a.lay[a.ops[s][1] + 1].nin, i, w2);  // (the last N2: unused)
  if (ty == N0) {  // (ops[s][2]: the embedding's weightless norm first)
    ldrow(a.emb + t * H, i, x);
    if (a.ops[s][2]) {
      const NW z = {};
      norm(x, z, a.eps, sm.red);
    }
    strow(a.h + t * H, i, x), strow(hs, i, x);
  } else {  // N1, N2: the product's output, its norm, the residual
    const Gm g = gemm(a, ty == N1 ? GO : GD, L, 0, gn);
    if (i == 0) watch(a.cnt + CS * (ty == N1 ? C_GO : C_GD), g.U);
    if (i == 0) stamp2(a, ty == N1 ? 24 : 25);
    tbar();
    take_row(g.y + (size_t)t * H, sm.pt[ty == N1 ? 0 : 1], land, stg, i, x);
    if (i == 0) stamp2(a, 4 * s);
    norm(x, w1, a.peps, sm.red);
    if (i == 0) stamp2(a, 4 * s + 1);
    float h[16];
    ldrow(hs, i, h);
#pragma unroll
    for (int k = 0; k < 16; k++) x[k] = x[k] + h[k];
    rbn<16>(x);
    strow(hs, i, x);  // (to global after the hand-off)
  }
  if (ty == N1) {  // pre-feedforward norm -> gate_up's operand
    norm(x, w2, a.eps, sm.red);
    if (i == 0) stamp2(a, 4 * s + 2);
    nv16(x, L.gu_gs, a.bgu + (i >> 4) * B16, t, i & 15);
    fence_pa();
    tbar();
    if (i == 0) stamp2(a, 4 * s + 3);
    if (i == 0) signal(a.cnt + CS * C_N1, 1);
    if (i == 0) stamp2(a, 30);
    tbar();  // (the zeroing's stores after the signal: they would hold up its release)
    zero_row(a.yo + (size_t)t * H, i);
    bool more = false;
    for (int s2 = s + 1; s2 < a.nops; s2++) more |= a.ops[s2][0] == N2;
    if (!more) ldrow(hs, i, x), strow(a.h + t * H, i, x);
  } else if (ty == N2 && a.ops[s][2]) {  // the final norm
    normf(x, a.fnorm + i * 16, a.eps, sm.red);
    strow(a.out + t * H, i, x);
    zero_row(a.yd + (size_t)t * H, i);
    ldrow(hs, i, x), strow(a.h + t * H, i, x);
    if (L.aux) strow(L.aux + t * H, i, x);
  } else if (ty == N2) {  // the next layer's input norm -> qkvg's operand
    norm(x, w2, a.eps, sm.red);
    if (i == 0) stamp2(a, 4 * s + 2);
    pieces(x, true, i, t, a.bq, a.pinv + 64, sm.red);
    fence_pa();
    tbar();
    if (i == 0) stamp2(a, 4 * s + 3);
    if (i == 0) signal(a.cnt + CS * C_N2, 1);
    if (i == 0) stamp2(a, 31);
    tbar();  // (the stores below after the signal)
    zero_row(a.yd + (size_t)t * H, i);
    ldrow(hs, i, x), strow(a.h + t * H, i, x);
    if (L.aux) strow(L.aux + t * H, i, x);
  } else {  // N0: the input norm -> qkvg's operand
    norm(x, w2, a.eps, sm.red);
    pieces(x, true, i, t, a.bq, a.pinv + 64, sm.red);
    fence_pa();
    tbar();
    if (i == 0) signal(a.cnt + CS * C_N2, 1);
  }
}
// the token group's start: the parts of o's / down's tiles; what the steps read, to L2 ahead of them; token t's residual
DI void token_init(const Args& a, Sm& sm, bf16* hs, int t, int gn) {
  const int i = tix();
  if (i < 2 * (H / 128)) {
    const int tile = i % (H / 128);
    sm.pt[i / (H / 128)][tile] = (uint8_t)parts(gemm0(a, i < H / 128 ? GO : GD, a.lay[0]), tile, gn);
  }
  if (i == 0) {
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      const Lay& L = a.lay[a.ops[s][1]];
      if (ty == QO) prefetch(a.attn + t * QD, QD * 2), prefetch(a.gate + t * QD, QD * 4);
      if (ty == N0) prefetch(a.emb + t * H, H * 2), prefetch(L.nin, H * 2);
      if (ty == N1) prefetch(L.npa, H * 2), prefetch(L.npf, H * 2);
      if (ty == N2) prefetch(L.npo, H * 2);
      if (ty == N2 && a.ops[s][2]) prefetch(a.fnorm, H * 4);
      if (ty == N2 && !a.ops[s][2]) prefetch(a.lay[a.ops[s][1] + 1].nin, H * 2);
    }
    if (!has(a, N0)) prefetch(a.h + t * H, H * 2);
  }
  if (!has(a, N0)) {
    float x[16];
    ldrow(a.h + t * H, i, x);
    strow(hs, i, x);
  }
}
// gate_up's tile -> silu(gate) x up -> down's operand, tokens 8 hf .. 8 hf + 7, by one warp of the streaming CTA that holds the tile's
// first unit (its part is counted last): lane l has token 8 hf + l / 4, block l % 4 (features 16 (l % 4) .. + 15 of the tile's 64)
#ifndef GLK_WARM
#define GLK_WARM 0  // gate_up's finish run once dry (no waits, no stores) at the start: its code in the instruction caches early
#endif
#ifndef GLK_FDIV
#define GLK_FDIV 1  // silu's division: 0 IEEE, 1 approximate reciprocal
#endif
#if GLK_WARM
__device__ __noinline__
#else
DI
#endif
void fin_gu(const Args& a, const Lay& L, const Gm& g, int tile, int hf, int gn, int sl, bool dry = false) {
  const int lane = threadIdx.x & 31, t = hf * 8 + (lane >> 2), b = lane & 3;
  const uint32_t n = parts(g, tile, gn);
  if (lane == 0 && sl >= 0) stamp2(a, sl);
  // (the last word the epilogue adds of this warp's tokens: a word another warp zeroes once it has read it could be missed)
  if (GLK_FGW && !dry && lane == 0 && hf * 8 < a.T) watch64(g.y + (size_t)(min(a.T, hf * 8 + 8) - 1) * 2 * FF + tile * 128 + 127, n);
  if (lane == 0 && sl >= 0) stamp2(a, sl + 1);
  __syncwarp();
  u64* p = g.y + (size_t)t * 2 * FF + tile * 128 + b * 16;
  if (t < a.T) {
    ulonglong2 v[16];  // gate 8, up 8
    for (uint32_t _it = 0;;) {
      GUARD(5, tile);
      uint32_t bad = 0;
#pragma unroll
      for (int k = 0; k < 16; k++) {
        v[k] = ld64x2(p + (k >> 3) * 64 + 2 * (k & 7));
        bad |= (((uint32_t)v[k].x ^ n) | ((uint32_t)v[k].y ^ n)) & 255u;
      }
      if (!bad || dry) break;
      atomicAdd(&g_retry[1], 1);
      __nanosleep(100);
    }
    if (lane == 0 && sl >= 0) stamp2(a, sl + 4);
    float x[16];
#pragma unroll
    for (int k = 0; k < 8; k++) {
      float g0 = sum_val(v[k].x), g1 = sum_val(v[k].y), u0 = sum_val(v[k + 8].x), u1 = sum_val(v[k + 8].y);
      rb2(g0, g1), rb2(u0, u1);
      if (GLK_FDIV) x[2 * k] = g0 * rcpa(1.0f + __expf(-g0)) * u0, x[2 * k + 1] = g1 * rcpa(1.0f + __expf(-g1)) * u1;
      else x[2 * k] = g0 / (1.0f + __expf(-g0)) * u0, x[2 * k + 1] = g1 / (1.0f + __expf(-g1)) * u1;
    }
    if (lane == 0 && sl >= 0) stamp2(a, sl + 5);
    {  // (nv16, its stores skipped when dry)
      float am = 0.0f;
#pragma unroll
      for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[k]));
      const float gs = L.d_gs;
      const uint32_t c8 = f8code(gs * (am * rcpa(6.0f)));
      const float sc = e4m3f(c8), inv = sc != 0.0f ? rcpa(sc * rcpa(gs)) : 0.0f;
      uint32_t w0, w1;
      float dq[16];
      codes<false>(x, inv, w0, w1, dq);
      if (!dry) bput(a.bd + (tile >> 2) * B16, 16, t, (tile & 3) * 4 + b, w0, w1, c8);
    }
    if (lane == 0 && sl >= 0) stamp2(a, sl + 2);
    if (!dry) fence_pa();
  }
  __syncwarp();
  if (dry) return;
  if (lane == 0) signal(a.cnt + CS * (C_D + (tile >> 2)), 1);
  if (lane == 0 && sl >= 0) stamp2(a, sl + 3);
  __syncwarp();  // (the zeroing's stores after the signal)
  if (t < a.T)
#pragma unroll
    for (int k = 0; k < 16; k++) __stcg(reinterpret_cast<ulonglong2*>(p + (k >> 3) * 64) + (k & 7), make_ulonglong2(0ull, 0ull));
}
// qkvg's tile (a head of q, k, v or the gate), tokens 4 qt .. 4 qt + 3, by one warp: lane l has features 2 l, 2 l + 1, 64 + 2 l, 65 + 2 l
DI void fin_gq(const Args& a, const Lay& L, const Gm& g, int tile, int qt, int gn) {
  const int lane = threadIdx.x & 31, t0 = 4 * qt, nt = min(a.T - t0, 4);
  if (nt <= 0) return;
  const uint32_t n = parts(g, tile, gn);
  if (lane == 0) watch64(g.y + (size_t)(t0 + nt - 1) * QKVG + tile * 128 + 127, n);  // (this warp's last token: see fin_gu)
  __syncwarp();
  ulonglong2 v[4][2];
  for (uint32_t _it = 0;;) {
    GUARD(6, tile);
    uint32_t bad = 0;
#pragma unroll
    for (int k = 0; k < 4; k++)
      if (k < nt) {
        const u64* py = g.y + (size_t)(t0 + k) * QKVG + tile * 128 + 2 * lane;
        v[k][0] = ld64x2(py), v[k][1] = ld64x2(py + 64);
        bad |= (((uint32_t)v[k][0].x ^ n) | ((uint32_t)v[k][0].y ^ n) | ((uint32_t)v[k][1].x ^ n) | ((uint32_t)v[k][1].y ^ n)) & 255u;
      }
    if (!__any_sync(~0u, bad)) break;
    atomicAdd(&g_retry[2], 1);
    __nanosleep(100);
  }
#pragma unroll
  for (int k = 0; k < 4; k++) {
    if (k >= nt) break;
    const int t = t0 + k;
    u64* py = g.y + (size_t)t * QKVG + tile * 128 + 2 * lane;
    float x[4] = {sum_val(v[k][0].x), sum_val(v[k][0].y), sum_val(v[k][1].x), sum_val(v[k][1].y)};
    rb2(x[0], x[1]), rb2(x[2], x[3]);
    __stcg(reinterpret_cast<ulonglong2*>(py), make_ulonglong2(0ull, 0ull)), __stcg(reinterpret_cast<ulonglong2*>(py + 64), make_ulonglong2(0ull, 0ull));
    if (tile < NH + NKV) {
      const float* nw = tile < NH ? a.qn : a.kn;
      const float r = rsqrtf(warp_sum(x[0] * x[0] + x[1] * x[1] + x[2] * x[2] + x[3] * x[3]) * (1.0f / HD) + a.eps);
      const float2 w0 = __ldg(reinterpret_cast<const float2*>(nw + 2 * lane)), w1 = __ldg(reinterpret_cast<const float2*>(nw + 64 + 2 * lane));
      x[0] *= r * w0.x, x[1] *= r * w0.y, x[2] *= r * w1.x, x[3] *= r * w1.y;
      if (L.rope) {  // (neox: feature j with j + 64)
        const float* cs = a.cs + a.pos[t] * HD;
        const float2 co = __ldg(reinterpret_cast<const float2*>(cs + 2 * lane)), si = __ldg(reinterpret_cast<const float2*>(cs + 64 + 2 * lane));
        const float u0 = x[0], u1 = x[1], v0 = x[2], v1 = x[3];
        x[0] = u0 * co.x - v0 * si.x, x[2] = v0 * co.x + u0 * si.x;
        x[1] = u1 * co.y - v1 * si.y, x[3] = v1 * co.y + u1 * si.y;
      }
    }
    if (tile < NH + 2 * NKV) {
      bf16* d;
      if (tile < NH) d = a.q + t * QD + tile * 128;
      else {
        const int64_t sl = a.slot[t];
        if (sl < 0) continue;
        d = (tile < NH + NKV ? L.kc : L.vc) + (sl / a.kv_bs) * a.kv_sb + (sl % a.kv_bs) * a.kv_sp + ((tile - NH) % NKV) * a.kv_sh;
      }
      *reinterpret_cast<__nv_bfloat162*>(d + 2 * lane) = __floats2bfloat162_rn(x[0], x[1]);
      *reinterpret_cast<__nv_bfloat162*>(d + 64 + 2 * lane) = __floats2bfloat162_rn(x[2], x[3]);
    } else {
      float* d = a.gate + t * QD + (tile - NH - 2 * NKV) * 128;
      *reinterpret_cast<float2*>(d + 2 * lane) = make_float2(x[0], x[1]);
      *reinterpret_cast<float2*>(d + 64 + 2 * lane) = make_float2(x[2], x[3]);
    }
  }
}
// a service SM: every warp runs the steps in order: the per-token steps (warps 0-12, CTA t < T), qkvg's tiles to finish (a warp each)
DI void service(const Args& a, Sm& sm, uint8_t* smem, int c, int nc) {
  const int warp = threadIdx.x >> 5, gn = nc - NSV;
  uint8_t* land = smem;
  bf16 *hs = reinterpret_cast<bf16*>(smem + LAND), *stg = hs + H;
  const bool tok = c < a.T && warp < NT / 32;
  if (tok) token_init(a, sm, hs, c, gn);
#pragma unroll 1
  for (int s = 0; s < a.nops; s++) {
    const int ty = a.ops[s][0];
    const Lay& L = a.lay[a.ops[s][1]];
    if (!is_gemm(ty)) {
      if (tok) token_step(a, sm, hs, stg, land, s, c, gn);
    } else if (ty == GQ) {
      const Gm g = gemm(a, ty, L, 0, gn);
#pragma unroll 1
      for (int k = c + NSV * warp; k < g.M / 128 * 4; k += NSV * 16) fin_gq(a, L, g, k >> 2, k & 3, gn);
    }
    if (threadIdx.x == 0) stamp(a, 4 + 4 * s);
    mark(40, s);
  }
}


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
  if (GLK_ATR == 1) {  // (the weight stream waits for these: the step's critical path first)
    asm volatile("cp.async.wait_all;" ::: "memory");
    bar();
    if (tid == 0) mbar_arrive(&sm.atr);
  }
  after_prev();
  if (tid == 0) stamp(a, 35);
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
  if (tid == 0) stamp(a, 39);
  float m0, m1, l0, l1, o[16][4];
#ifndef GLK_ATREP
#define GLK_ATREP 1
#endif
#pragma unroll 1
  for (int rep = 0; rep < GLK_ATREP; rep++) {
  if (rep == 1 && tid == 0) stamp(a, 33);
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
        s[jn][e] = key <= p && key >= p - a.at.wl ? s[jn][e] * a.at.scale : -INFINITY;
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
  }
  if (tid == 0) stamp(a, 36);
  // the warps of a head -> the CTA's partial (warp j = 0 sums; the others' through the K / V space)
  if (cq == 0) wml[w * 16 + gq] = make_float2(m0, l0), wml[w * 16 + gq + 8] = make_float2(m1, l1);
  bar();
  float M0 = -INFINITY, M1 = -INFINITY;
#pragma unroll
  for (int jj = 0; jj < WPH; jj++) M0 = fmaxf(M0, wml[(h + HPC * jj) * 16 + gq].x), M1 = fmaxf(M1, wml[(h + HPC * jj) * 16 + gq + 8].x);
  const float f0 = m0 == -INFINITY ? 0.0f : exp2f(m0 - M0), f1 = m1 == -INFINITY ? 0.0f : exp2f(m1 - M1);
  const int r0 = h * 16 + gq, r1 = r0 + 8;
  float* buf = reinterpret_cast<float*>(sk);  // [WPH - 1][ROWS][RS]
  if (j > 0) {
    float* b = buf + (j - 1) * ROWS * RS;
#pragma unroll
    for (int n = 0; n < 16; n++) {
      *reinterpret_cast<float2*>(b + r0 * RS + 8 * n + 2 * cq) = make_float2(f0 * o[n][0], f0 * o[n][1]);
      *reinterpret_cast<float2*>(b + r1 * RS + 8 * n + 2 * cq) = make_float2(f1 * o[n][2], f1 * o[n][3]);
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
    const float i0 = L0 > 0.0f ? 1.0f / L0 : 0.0f, i1 = L1 > 0.0f ? 1.0f / L1 : 0.0f;
    bf16* pb = reinterpret_cast<bf16*>(a.at.part) + ((size_t)grp * NCH + rank) * ROWS * HD;
#pragma unroll
    for (int n = 0; n < 16; n++) {
      float2 x0 = make_float2(f0 * o[n][0], f0 * o[n][1]), x1 = make_float2(f1 * o[n][2], f1 * o[n][3]);
#pragma unroll
      for (int jj = 0; jj < WPH - 1; jj++) {
        const float2 y0 = *reinterpret_cast<const float2*>(buf + jj * ROWS * RS + r0 * RS + 8 * n + 2 * cq);
        const float2 y1 = *reinterpret_cast<const float2*>(buf + jj * ROWS * RS + r1 * RS + 8 * n + 2 * cq);
        x0.x += y0.x, x0.y += y0.y, x1.x += y1.x, x1.y += y1.y;
      }
      if (GLK_ATQ) {
        const __nv_bfloat162 b0 = __floats2bfloat162_rn(x0.x * i0, x0.y * i0), b1 = __floats2bfloat162_rn(x1.x * i1, x1.y * i1);
        __stcg(reinterpret_cast<unsigned*>(pb + r0 * HD + 8 * n + 2 * cq), *reinterpret_cast<const unsigned*>(&b0));
        __stcg(reinterpret_cast<unsigned*>(pb + r1 * HD + 8 * n + 2 * cq), *reinterpret_cast<const unsigned*>(&b1));
      } else {
        __stcg(reinterpret_cast<float2*>(pp + r0 * HD + 8 * n + 2 * cq), x0), __stcg(reinterpret_cast<float2*>(pp + r1 * HD + 8 * n + 2 * cq), x1);
      }
    }
    if (cq == 0) __stcg(pml + rank * ROWS + r0, make_float2(M0, L0)), __stcg(pml + rank * ROWS + r1, make_float2(M1, L1));
  }
  bar();  // (the borrowed stages are free; the partials written)
  if (GLK_ATQ) {
    if (tid == 0) signal(a.cnt + CS * C_AT, 1), stamp(a, 37), mbar_arrive(&sm.atd);
    return;
  }
  if (tid == 0) {
    if (!GLK_ATDL) mbar_arrive(&sm.atd);
    signal(a.cnt + CS * (C_AG + grp), 1);
    wait_ge(a.cnt + CS * (C_AG + grp), NCH);
    stamp(a, 37);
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
    if (GLK_ATB) *reinterpret_cast<float2*>(reinterpret_cast<float*>(sk) + (row - rank * ROWS / NCH) * HD + d) = __bfloat1622float2(o2);
  }
  if (GLK_ATB) {  // sigmoid(gate) x attention (as QO) -> o_proj's operand: thread (row, block of 16)
    bar();
    const int rr = tid >> 3, b = tid & 7, row2 = rank * ROWS / NCH + rr;
    if (row2 < (rank + 1) * ROWS / NCH) {
      const int t = row2 % 16, hh = g * (NH / NKV) + grp % (NH / NKV / HPC) * HPC + row2 / 16, i = hh * (HD / 16) + b;
      const float* av = reinterpret_cast<const float*>(sk) + rr * HD + b * 16;
      const float4* g4 = reinterpret_cast<const float4*>(a.gate + t * QD + i * 16);
      float x[16];
#pragma unroll
      for (int k = 0; k < 4; k++) {
        const float4 gg = __ldcg(g4 + k);
        const float gv[4] = {gg.x, gg.y, gg.z, gg.w};
#pragma unroll
        for (int e = 0; e < 4; e += 2) {
          const int q = 4 * k + e;
          float g0 = gv[e], g1 = gv[e + 1];
          rb2(g0, g1);
          float s0 = rcpa(1.0f + __expf(-g0)), s1 = rcpa(1.0f + __expf(-g1));
          rb2(s0, s1);
          x[q] = s0 * av[q], x[q + 1] = s1 * av[q + 1];
          rb2(x[q], x[q + 1]);
        }
      }
      pieces1(x, GLK_ATGS, i, t, a.bo);
    }
    if (c == 0 && tid < 64) a.pinv[tid] = 1.0f / (GLK_ATGS * float(1 << (3 * (tid >> 4))));
    fence_pa();
  }
  bar();
  if (tid == 0) signal(a.cnt + CS * C_AT, 1), stamp(a, 38);
  if (tid == 0 && GLK_ATDL) mbar_arrive(&sm.atd);
}
DI int gu_fins(const Args& a, int c, int gn) {  // the gate_up halves this streaming CTA finishes (two per tile whose first unit it holds)
  for (int s = 0; s < a.nops; s++)
    if (a.ops[s][0] == GU) {
      const Gm g = gemm(a, GU, a.lay[a.ops[s][1]], c, gn);
      int f = 0;
      for (int r = 0; r < g.R; r++) {
        const Rd d = rnd(g, r, c, gn);
        if (d.v1 > d.v0 && d.k0 == 0) f += (d.v1 - 1 + d.ks) / d.ks - (d.v0 - 1 + d.ks) / d.ks;
      }
      return 2 * f;
    }
  return 0;
}
__global__ void __launch_bounds__(512, 1) glk(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ Sm sm;
  const int th = threadIdx.x, lane = th & 31, nc = gridDim.x;
  const int warp = uni(th >> 5);
#ifndef GLK_TRIG_END
  if (GLK_PDL) asm volatile("griddepcontrol.launch_dependents;" ::: "memory");  // (the next kernel's CTAs take SMs as this one's leave)
#endif
  if (blockIdx.x < NSV) {
    after_prev();
    if (th == 0) stamp(a, 0);
    service(a, sm, ring, blockIdx.x, nc);
    __syncthreads();
#ifdef GLK_TRIG_END
    if (GLK_PDL) asm volatile("griddepcontrol.launch_dependents;" ::: "memory");
#endif
    if (th == 0 && atomicAdd(a.cnt + CS * C_DONE, 1u) == (uint32_t)nc - 1)
      for (int i = 0; i < NCNT; i++) a.cnt[CS * i] = 0;
    return;
  }
  const int c = blockIdx.x - NSV, gn = nc - NSV;  // (the streaming CTA's index and count)
  if (th == 0) {
    for (int i = 0; i < NS; i++) mbar_init(&sm.fa[i], 1), mbar_init(&sm.fb[i], 1), mbar_init(&sm.empty[i], 1);
    for (int i = 0; i < 2; i++) mbar_init(&sm.af[i], 1), mbar_init(&sm.ae[i], 128);
    for (int i = 0; i < 8; i++) mbar_init(&sm.tqf[i], 1), mbar_init(&sm.tqe[i], 1);
    mbar_init(&sm.pib, 32);
    mbar_init(&sm.fdone, max(1, gu_fins(a, c, gn)));
    mbar_init(&sm.atd, 1), mbar_init(&sm.atr, 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  if (warp == 2) tc_alloc(&sm.tmem, 256);
  tc_before();
  __syncthreads();
  tc_after();
  const uint32_t tm = sm.tmem;
  const bool at = has_att(a, gn) && c < att::GRID;  // (this CTA's warps 4-15 run the attention first)
#ifdef GLK_WAIT_ALL
  after_prev();
#else
  if (warp != 0 && !(at && warp >= 4)) after_prev();
#endif
  if (th == 0) stamp(a, 0);
  if (at && warp >= 4) attention(a, sm, ring, c);

  if (warp == 0) {  // ---- weight stream
    const int issue = lane == 0;
    const uint64_t once = evict_first();
    Ring r;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
      if (GLK_FW && ty == GD && has(a, GU) && gu_fins(a, c, gn) > 0) mw(&sm.fdone, 0, 19);
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
      const Rd d = rnd(g, rr, c, gn);
#pragma unroll 1
      for (int v = d.v0; v < d.v1; v++, r.next()) {
        const int u = unit(g, d, v);
        if (r.n >= NS) mw(&sm.empty[r.i], r.ph ^ 1, 10);
        else if (at && r.i >= att::AST) mw(&sm.atd, 0, 21);
        if (GLK_ATR == 1 && at && r.n == 0) mw(&sm.atr, 0, 22);
        if (GLK_ATR == 2 && at && r.n == 0) mw(&sm.atd, 0, 22);
        if (r.n >= GLK_INFL) {  // the stage GLK_INFL back has landed
          const uint32_t m = r.n - GLK_INFL;
          mw(&sm.fa[m % NS], (m / NS) & 1, 12);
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
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
      const int pt = ty == GO ? QO : ty == GU ? N1 : ty == GD ? GU : has(a, N0) ? N0 : N2;
      const bool dep = has(a, pt);
      if (ty != GD && g.n > 0 && dep) {
        const bool atb = GLK_ATB && ty == GO && has_att(a, gn);
        if (lane == 0) wait_ge(a.cnt + CS * (atb ? C_AT : ty == GO ? C_QO : ty == GU ? C_N1 : C_N2), atb ? att::GRID : a.T), fence_pa();
        __syncwarp();
      }
      if (lane == 0 && ty != GD) stamp(a, 1 + 4 * s);
      if (g.N == 64 && g.n > 0) {  // the pieces' scales, for the epilogue (loaded here: after the operand's acquire, long before the sums)
        const float* pv = a.pinv + (ty == GO ? 0 : 64);
        sm.pi[lane] = __ldcg(pv + lane), sm.pi[32 + lane] = __ldcg(pv + 32 + lane);
        mbar_arrive(&sm.pib);
      }
      bool first = true;
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
      const Rd d = rnd(g, rr, c, gn);
      int ok = ty == GD && dep ? d.v0 : d.v1;  // units whose operand is known to be there
#pragma unroll 1
      for (int u = d.v0; u < d.v1; u++, r.next()) {
        const int k = d.k0 + u % d.ks;
        if (u >= ok) {
          for (uint32_t _it = 0;;) {
            GUARD(7, (uint32_t)((d.k0 + ok % d.ks) << 8) | (ld_acq(a.cnt + CS * (C_D + d.k0 + ok % d.ks)) & 255u));
            const int v = ok + lane;
            const bool there = v >= d.v1 || (int)(ld_acq(a.cnt + CS * (C_D + d.k0 + v % d.ks)) - 8u) >= 0;
            const uint32_t miss = __ballot_sync(~0u, !there);
            const int n = miss ? __ffs(miss) - 1 : 32;
            if (n) { ok += n; break; }
            __nanosleep(GLK_PNS);
          }
          if (lane == 0) {
            fence_pa();
            if (first) stamp(a, 1 + 4 * s);
            if (u == d.v0 && rr < 3) stamp(a, 30 + rr);
            if (u + 32 >= d.v1 && rr == g.R - 1) stamp(a, 34);
          }
          __syncwarp();
        }
        first = false;
        if (r.n >= NS) mw(&sm.empty[r.i], r.ph ^ 1, 11);
        mbar_expect_if(sa(&sm.fb[r.i]), g.bsz, issue);
        bulk_load_if(sa(ring + r.i * STAGE + SA), (uint64_t)(g.b + (size_t)k * g.bsz), g.bsz, sa(&sm.fb[r.i]), keep, issue);
      }
      }
    }
  } else if (warp == 2) {  // ---- tensor cores
    const int issue = elect_lane();
    const uint32_t sfa = tm + 128, sfb = tm + 160;
    Ring r;
    int seg = 0;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
      const uint32_t idesc = (1u << 7) | (1u << 10) | ((uint32_t)(g.N >> 3) << 17) | (8u << 24), boff = g.N / 8 * 1024;
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
      const Rd d = rnd(g, rr, c, gn);
#pragma unroll 1
      for (int u = d.v0; u < d.v1; seg++) {
        const int end = min(d.v1, (u / d.ks + 1) * d.ks), j = seg & 1;
        if (seg >= 2) mw(&sm.ae[j], ((seg >> 1) - 1) & 1, 13), tc_after();
        const uint32_t acc = tm + j * 64;
#pragma unroll 1
        for (const int first = u; u < end; u++, r.next()) {
          mw(&sm.fa[r.i], r.ph, 14);
          mw(&sm.fb[r.i], r.ph, 15);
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
      if (lane == 0) stamp(a, 2 + 4 * s);
    }
  } else if (warp >= 4 && warp < 8) {  // ---- epilogue
    const int qd = warp & 3, row = qd * 32 + lane, et = th - 128;
    int seg = 0, npi = 0, nhf = 0;
    uint32_t J = 0;
    const auto hand = [&](int tile) {  // a tile to worker J % 8
      if (et == 0) {
        if (J >= 8) mw(&sm.tqe[J & 7], ((J >> 3) & 1) ^ 1, 16);
        sm.tq[J & 7] = tile;
        mbar_arrive(&sm.tqf[J & 7]);
      }
      J++;
    };
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lay[a.ops[s][1]], c, gn);
      bool first = true;
#pragma unroll 1
      for (int rr = 0; rr < g.R; rr++) {
      const Rd d = rnd(g, rr, c, gn);
#pragma unroll 1
      for (int u = d.v0; u < d.v1; seg++) {
        const int tile = d.t0 + u / d.ks, end = min(d.v1, (u / d.ks + 1) * d.ks), j = seg & 1;
        const bool head = u % d.ks == 0 && d.k0 == 0;  // (the tile's first unit: gate_up's rounds are of whole tiles)
        u = end;
        const float ws = __ldg(g.ws + tile * 128 + row);
        const bool hf = GLK_HF && ty == GU && head;
        const uint32_t np = hf ? parts(g, tile, gn) : 0u;
        u64* y = g.y + tile * 128 + row;
        u64 o[TM];  // (the other parts' sums: loaded before the accumulator is there)
        if (hf && np > 1)
#pragma unroll
          for (int t = 0; t < TM; t++) o[t] = t < a.T ? ld64(y + (size_t)t * g.M) : 0ull;
        mw(&sm.af[j], (seg >> 1) & 1, 17);
        tc_after();
        float v[TM];
        const uint32_t ta = tm + ((uint32_t)(qd * 32) << 16) + j * 64;
        if (g.N == 64) {
          if (first) mw(&sm.pib, (npi++) & 1, 20);
          first = false;
#pragma unroll
          for (int t = 0; t < TM; t++) v[t] = 0.0f;
#pragma unroll
          for (int p = 0; p < 4; p++)
#pragma unroll
            for (int h = 0; h < 2; h++) {
              float w[8];
              tc_ld8(ta + p * 16 + h * 8, w);
#pragma unroll
              for (int e = 0; e < 8; e++) v[h * 8 + e] += w[e] * sm.pi[p * 16 + h * 8 + e];
            }
        } else {
          float w[8];
          tc_ld8(ta, w);
#pragma unroll
          for (int e = 0; e < 8; e++) v[e] = w[e];
          tc_ld8(ta + 8, w);
#pragma unroll
          for (int e = 0; e < 8; e++) v[8 + e] = w[e];
        }
        tc_before();
        mbar_arrive(&sm.ae[j]);
        if (hf) {
          const int hs = nhf++;
          if (et == 0 && hs < 5) stamp2(a, 32 + 6 * hs);
          if (np > 1) {
            for (uint32_t _it = 0;;) {
              GUARD(9, tile);
              uint32_t bad = 0;
#pragma unroll
              for (int t = 0; t < TM; t++)
                if (t < a.T) bad |= ((uint32_t)o[t] ^ (np - 1)) & 255u;
              if (!bad) break;
              atomicAdd(&g_retry[1], 1);
              __nanosleep(100);
#pragma unroll
              for (int t = 0; t < TM; t++)
                if (t < a.T) o[t] = ld64(y + (size_t)t * g.M);
            }
#pragma unroll
            for (int t = 0; t < TM; t++)
              if (t < a.T) __stcg(reinterpret_cast<unsigned long long*>(y + (size_t)t * g.M), 0ull);
          }
#pragma unroll
          for (int t = 0; t < TM; t++) v[t] = v[t] * ws + (np > 1 && t < a.T ? sum_val(o[t]) : 0.0f);
          if (et == 0 && hs < 5) stamp2(a, 32 + 6 * hs + 1);
          // (bf16, as gate_up's output) up to smem; silu(gate) x up there; each (token, 16 features) to down's operand
          bar_sync(5, 128);  // (the last tile's are read)
          if (row >= 64)
#pragma unroll
            for (int t = 0; t < TM; t++) sm.xs[t * 64 + row - 64] = __float2bfloat16_rn(v[t]);
          bar_sync(5, 128);
          if (row < 64) {
#pragma unroll
            for (int t = 0; t < TM; t++) {
              const float gt = __bfloat162float(__float2bfloat16_rn(v[t])), ut = __bfloat162float(sm.xs[t * 64 + row]);
              sm.xs[t * 64 + row] = __float2bfloat16_rn((GLK_FDIV ? gt * rcpa(1.0f + __expf(-gt)) : gt / (1.0f + __expf(-gt))) * ut);
            }
            if (et == 0 && hs < 5) stamp2(a, 32 + 6 * hs + 4);
            bar_sync(6, 64);
            const int tt = et >> 2, b = et & 3;
            if (tt < a.T) {
              const uint4* p = reinterpret_cast<const uint4*>(sm.xs + tt * 64 + b * 16);
              const uint4 h0 = p[0], h1 = p[1];
              const uint32_t hw[8] = {h0.x, h0.y, h0.z, h0.w, h1.x, h1.y, h1.z, h1.w};
              float x[16];
#pragma unroll
              for (int k = 0; k < 8; k++) {
                const float2 f = __bfloat1622float2(*reinterpret_cast<const __nv_bfloat162*>(&hw[k]));
                x[2 * k] = f.x, x[2 * k + 1] = f.y;
              }
              nv16(x, a.lay[a.ops[s][1]].d_gs, a.bd + (tile >> 2) * B16, tt, (tile & 3) * 4 + b);
              if (et == 0 && hs < 5) stamp2(a, 32 + 6 * hs + 2);
              fence_pa();
            }
            bar_sync(6, 64);
            if (et == 0) signal(a.cnt + CS * (C_D + (tile >> 2)), 2);
            if (et == 0 && hs < 5) stamp2(a, 32 + 6 * hs + 3);
          }
        } else {
#pragma unroll
          for (int t = 0; t < TM; t++)
            if (t < a.T) sum_add(y + (size_t)t * g.M, v[t] * ws);
          if (ty == GU && head) hand(2 * tile), hand(2 * tile + 1);  // (two workers: tokens 0 .. 7, 8 .. 15)
        }
      }
      }
      if (ty == GU)
        for (int k = 0; k < 8; k++) hand(-1);
      if ((ty == GO || ty == GD) && et == 0 && g.n > 0) red_add(a.cnt + CS * (ty == GO ? C_GO : C_GD), g.n);
      if (et == 0) stamp(a, 3 + 4 * s);
      mark(33, s);
    }
  } else if (warp >= 8) {  // ---- workers: gate_up's tiles
    mark(30, 0);
    const int w = warp - 8;
    uint32_t ph = 0;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      if (a.ops[s][0] != GU) continue;
      const Lay& L = a.lay[a.ops[s][1]];
      const Gm g = gemm(a, GU, L, c, gn);
      if (GLK_WARM) fin_gu(a, L, g, 0, 0, gn, -1, true);
#pragma unroll 1
      for (int n = 0;; n++) {
        mw(&sm.tqf[w], ph, 18);
        const int v = sm.tq[w];
        __syncwarp();
        if (lane == 0) mbar_arrive(&sm.tqe[w]);
        ph ^= 1;
        if (v < 0) break;
        fin_gu(a, L, g, v >> 1, v & 1, gn, n == 0 && w < 5 ? 32 + 6 * w : -1);
        if (lane == 0) mbar_arrive(&sm.fdone);
        mark(31, v);
      }
    }
  }
  mark(32, warp);
  tc_before();
  __syncthreads();
  tc_after();
  if (warp == 2) tc_free(tm, 256);
#ifdef GLK_TRIG_END
  if (GLK_PDL) asm volatile("griddepcontrol.launch_dependents;" ::: "memory");
#endif
  if (th == 0 && atomicAdd(a.cnt + CS * C_DONE, 1u) == (uint32_t)nc - 1) {
    for (int i = 0; i < NCNT; i++) a.cnt[CS * i] = 0;
  }
}
// (timing of the per-token steps' pieces in isolation: one CTA, the worker threads)
__global__ void __launch_bounds__(512, 1) pbench(const bf16* xin, uint8_t* B, float* pinv, const bf16* w, u64* out) {
  __shared__ Sm sm;
  if (threadIdx.x >= NT) return;
  const int i = tix();
  float x[16];
  NW nw;
  ldw(w, i, nw);
  ldrow(xin, i, x);
  tbar();
  long long c[6];
  c[0] = clock64();
  for (int r = 0; r < 8; r++) {  // (a barrier-reduction alone)
    float v = bred(x[r], sm.red, false);
    x[r] += v * 1e-30f;
  }
  tbar();
  c[1] = clock64();
  for (int r = 0; r < 8; r++) norm(x, nw, 1e-6f, sm.red);
  tbar();
  c[2] = clock64();
  for (int r = 0; r < 8; r++) pieces(x, true, i, 0, B, pinv, sm.red);
  tbar();
  c[3] = clock64();
  float y[16];
  ldrow(xin, i, y);
  tbar();
  c[4] = clock64();
  for (int r = 0; r < 8; r++) nv16(y, 3.0f, B + (i >> 4) * B16, 1, i & 15), y[r] += 1e-3f;
  tbar();
  c[5] = clock64();
  if (i == 0) for (int k = 0; k < 4; k++) out[k] = (c[k + 1 + (k == 3)] - c[k + (k == 3)]) / 8;
}
}  // namespace

extern "C" int glk_pbench(const void* x, void* B, void* pinv, const void* w, void* out) {
  pbench<<<1, 512>>>((const bf16*)x, (uint8_t*)B, (float*)pinv, (const bf16*)w, (u64*)out);
  return (int)cudaDeviceSynchronize();
}
extern "C" int glk_live(unsigned* p) {
#ifdef GLK_DBG
  return (int)cudaMemcpyToSymbol(g_live, &p, sizeof(p));
#else
  return 0;
#endif
}
extern "C" int glk_dbg(unsigned* o) {
#ifdef GLK_DBG
  int e = (int)cudaMemcpyFromSymbol(o, g_dbg, 256);
  unsigned z[64] = {};
  return e + (int)cudaMemcpyToSymbol(g_dbg, z, 256);
#else
  o[0] = 0;
  return 0;
#endif
}
extern "C" int glk_retries(int* o) {
  int e = (int)cudaMemcpyFromSymbol(o, g_retry, 16);
  int z[4] = {0, 0, 0, 0};
  return e + (int)cudaMemcpyToSymbol(g_retry, z, 16);
}
extern "C" int glk_sizes(int* o) {
  o[0] = sizeof(Args), o[1] = sizeof(Lay), o[2] = NCNT * CS, o[3] = SMEM, o[4] = B16, o[5] = B64, o[6] = NSV, o[7] = att::NCH;
  return 0;
}
extern "C" int glk_run(const void* args, int nc, void* stream) {
  static const cudaError_t set = cudaFuncSetAttribute(glk, cudaFuncAttributeMaxDynamicSharedMemorySize, SMEM);
  if (set) return (int)set;
  cudaLaunchConfig_t c = {};
  cudaLaunchAttribute at[1];
  c.gridDim = dim3(nc), c.blockDim = dim3(512), c.dynamicSmemBytes = SMEM, c.stream = (cudaStream_t)stream;
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization, at[0].val.programmaticStreamSerializationAllowed = GLK_PDL;
  c.attrs = at, c.numAttrs = 1;
  if (const cudaError_t e = cudaLaunchKernelEx(&c, glk, *reinterpret_cast<const Args*>(args))) return (int)e;
  return (int)cudaGetLastError();
}
