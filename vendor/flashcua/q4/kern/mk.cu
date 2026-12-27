// The Qwen4-35B-A3B verify megakernel: one launch per run of linear-attention layers, one CTA per SM, T <= 8 tokens of one request.
// Every CTA walks the same list of operations (Args::ops); in each it holds a fixed part of the weights. There is no barrier between
// operations: a value's readers poll the value itself (acc_*: sums with a part count; tag_*: words tagged with launch and operation).
//
// Warps of a CTA: 0-3 epilogue (tensor memory lanes), 4 weight stream, 5 tensor core issue, 6-7 clear the next launch's sums,
// 8-15 prologue and SIMT work, one warp per token. The stream runs ahead of the operations by the ring's size.
//
// The 4-stream residual state stays in shared memory for the whole launch: CTA c < 128 keeps 128 of the 8192 columns (for the norms and
// the down projection), CTA c >= 80 keeps 32 features of all 4 streams (for the gated mix); both apply every block output themselves.
#include <type_traits>
#include "dev.cuh"
#ifndef Q4K_TS
#define Q4K_TS C(4) C(6) C(8)
#endif
using namespace q4;

#ifdef Q4K_TRACE
#define TR(cond, role, op) if (cond) *(volatile uint32_t*)(a.prof + (c * 64 + 62) * 8 + (role)) = (op) + 1
#else
#define TR(cond, role, op)
#endif
#ifdef Q4K_PROF
#define ST(cond, op, k) if (cond) a.prof[(c * 64 + (op)) * 8 + (k)] = (uint32_t)clock() - sm.t0
#else
#define ST(cond, op, k)
#endif

#ifndef Q4K_TOPALL
#define Q4K_TOPALL 0  // (1: every CTA picks the experts itself; correct, but 0.5 - 1 % slower)
#endif
#ifndef Q4K_REDUX
#define Q4K_REDUX 1
#endif
#ifndef Q4K_REP
#define Q4K_REP 1
#endif
#ifndef Q4K_NPARK
#define Q4K_NPARK 9
#endif
#ifndef Q4K_NS
#define Q4K_NS 4  // more shared memory than ~190 KB leaves the SM too little L1 for its small loads and sums (measured: 8 stages cost 15 %)
#endif
namespace {
constexpr int NC = 144, H = 2048, HC = 4, TM = 8, NS = Q4K_NS;        // CTAs, hidden size, streams, tokens, ring stages
constexpr int STAGE = 16384;                                     // a stage: 128 rows x 128 bytes (64 bf16 or 128 e4m3 values)
constexpr int NDOWN = 128, UP0 = NC - 64;                        // CTAs with a down part; the first CTA with an up part
constexpr int GPS = 16;                                          // parts of a stream's down sums
constexpr int R_INJ = 256, R_SSQ = 260, NROW = 264;              // rows of the down sums: low rank, injection, sums of squares
constexpr int NVS = STAGE + 2048;                                // an NVFP4 stage: 128 rows x 256 values and their block scales
constexpr int EPAR = 17;                                         // parts of a MoE output: 8 routes x 2 stages, the shared expert
constexpr int KP = 768, NIN = 12288, NBA = 64;                   // in_proj: values per K part (768, 640, 640), rows, b / a rows
DI int kp0(int p) { return p ? 128 + p * 640 : 0; }
constexpr uint32_t TCOLS = 512, PARK0 = 32, NPARK = Q4K_NPARK, PCOLS = 48;   // tensor memory: 2 x 8 columns of sums, 8 of an operand's
                                                                                         // block scales, then parked stages (weights, block scales)
constexpr float SSQ_S = 1.0f / 1024.0f;
// the expert steps run in this order: RTR, EXB (the first expert product's operand), TOP, EX1, SH2, EX2
enum OpType : uint8_t { HCD, HCU, INP, GDN, OUT, RTR, SH2, TOP, EX1, EX2, EXB };
struct Op {
  uint8_t type, lay, hc;
  uint8_t src;    // HCD / HCU: the operation whose sums are the block output (255: the launch's input)
  uint8_t prev;   // HCD / HCU: the previous HCD, whose injection rows weight the block output (255: the launch's input)
  uint8_t parts;  // of src's sums
  uint8_t dep;    // the operation whose tagged words this one reads
  uint8_t rk;     // its rank among the launch's operations that write the same words
  uint32_t acc;   // its sums' place
};
struct HcD { const bf16 *norm, *down, *inj, *up; };
struct LayD {  // 128 bytes + 2 x 32
  HcD hc[2];
  const uint8_t *inp;                          // packed in_proj_qkvz, e4m3
  const bf16* ba;                              // [64][2048]: b, then a
  const uint8_t* outw;                         // packed out_proj, e4m3
  const bf16 *conv, *gnorm;                    // [8192][4], [128]
  const float *alog, *dt;                      // [32] each
  float* S;                                    // recurrent states [slot][32][128][128]
  bf16* C;                                     // convolution states
  const int* slots;                            // the request's state slots, one per token
  int64_t s_slot, c_slot;                      // strides (elements)
  int c_ch, c_pos;
  const float *inp_s, *out_s;                  // scales [3][12288] and [8][2048]: per row and K part
  const bf16 *gate, *sgate;                    // router, packed [8 K parts][2 tiles]; the shared expert's gate [2048]
  const uint8_t *sh1, *sh2;                    // shared expert, e4m3: [4 K parts][8 tiles], [16 tiles]
  const float *sh1_s, *sh2_s;                  // [4][1024], [2048]
  const uint8_t *ex1, *ex2;                    // routed experts, NVFP4 stages with their scales: [256][8 tiles][8], [256][16 tiles][2]
  const float *ex1_s, *ex2_s;                  // [256] each
  float gs1, gs2;                              // the activations' static scales (1 / input scale) of the two expert products
};
struct Args {
  const LayD* lay;
  const int* accepted;
  const bf16 *h, *out, *shared, *sgate, *inj;
  bf16 *h_out, *y_out, *inj_out;
  unsigned long long *acc, *count;
  uint32_t *y, *inp, *core, *ssq;
  unsigned long long* routes;                               // [8][8] {weight's upper 24 bits | expert, tag}
  uint32_t* prof;  // (-DQ4K_PROF)
 //  // sums [2][op][ACC_W]; launch counter; tagged words
  int nlay, nops, T, nacc;                                  // nacc: words of one copy of the sums
  float eps, geps, qscale;                                // RMSNorm of the streams, of the heads; the query's scale
  Op ops[56];
};
struct Smem {
  alignas(1024) uint8_t ring[NS][NVS];
  alignas(1024) uint8_t xb[2][H / 32 * 128];        // B operands (256 bf16, 768 e4m3 or 2048 e2m1 values)
  alignas(1024) uint8_t xs4[2][8 * 256 + 512];      // an e2m1 operand's block scales
  float xsc[4][2][TM];                              // an operand's scale per token (two experts' operands); by operand number mod 4: the epilogue
                                                    // reads them after the products, when the operand's own slot may already be in use again
  alignas(16) float S[32][128];                     // the recurrent state's rows of this CTA
  float hs[TM][128], hx[HC][TM][32], xs[HC][TM][32], mix[HC][TM][32];
  alignas(16) float qn[TM][128], kn[TM][128];
  float v[TM][32], gz[TM][32], os[TM][32], dec[TM], beta[TM], rr[HC][TM];
  alignas(16) bf16 raw[TM + 3][288];                // q, k, v of the last 3 tokens and the step's, before the convolution
  alignas(16) LayD lay[8];
  alignas(8) uint64_t full[NS], empty[NS], xf[2], xe[2], df[2], de[2], sf, se, sl, rt;
  uint32_t tmem, t0;
  // the MoE step's routes: experts in use (eid[0 .. nex - 1], ascending), each token's weight and which of its routes goes to expert d
  uint32_t mask[8];
  int nex;
  uint8_t eid[64];
  int8_t sel[64][TM];
  float rw[TM][8];
#ifdef Q4K_PAD
  uint8_t pad[Q4K_PAD];
#endif
  int slots[8][TM], acc_tok;                        // the state slots of every layer, accepted tokens of the last step
};
struct Ring {  // position in a ring of barriers
  uint32_t n = 0, i = 0, ph = 0;
  DI void next(uint32_t size) { n++; if (++i == size) i = 0, ph ^= 1; }
};
DI bool dynamic(int type) { return type == EX1 || type == EX2; }
// the stages of one operation on one CTA: n stages from place o0 of a list whose segments (row tiles) have `per` stages; in0: o0's place
// within its segment
struct Plan {
  int type = 0, n = 0, o0 = 0, per = 1, kind = KBF, in0 = 0;
  const uint8_t* w = nullptr;
  int64_t stride = 0;
  DI uint32_t bytes() const { return kind == KNV ? NVS : STAGE; }
};
DI Plan uplan(const Op& o, const Smem& sm, int c);
struct Step {  // a position in a plan
  int st = 0, in = 0, seg = 0;
  DI void start(const Plan& p) { st = 0, in = p.in0, seg = 0; }
  DI int run(const Plan& p) const { const int a = p.per - in, b = p.n - st; return a < b ? a : b; }  // stages to the segment's (or the list's) end
  DI void go(const Plan& p, int k) { st += k, in += k; if (in == p.per) in = 0, seg++; }
  DI const uint8_t* at(const Plan& p, const Smem& sm) const {
    const int q = p.o0 + st;
    if (p.type == EX1) return p.w + (size_t)(sm.eid[q >> 6] * 64 + (q & 63)) * NVS;
    if (p.type == EX2) return p.w + (size_t)(sm.eid[q >> 5] * 32 + (q & 31)) * NVS;
    return p.w + seg * p.stride + (size_t)in * STAGE;
  }
  DI int chunk(const Plan& p) const {  // which 1024 bytes a row of the B operand the stage meets
    const int q = p.o0 + st;
    return p.type == EX2 ? ((q >> 5) - (p.o0 >> 5)) * 2 + (q & 1) : in;
  }
};
__device__ __noinline__ Plan plan(const Op o, const Smem& sm, int c) {
  const LayD& l = sm.lay[o.lay];
  const auto b = [](const bf16* p) { return reinterpret_cast<const uint8_t*>(p); };
  const auto fix = [&](int nseg, int nst, int kind, const uint8_t* w, int64_t stride = 0) { return Plan{o.type, nseg * nst, 0, nst, kind, 0, w, stride}; };
  switch (o.type) {
    case HCD: if (c < NDOWN) return fix(1, 2, KBF, b(l.hc[o.hc].down) + (size_t)c * 2 * STAGE); break;
    case HCU: if (c >= UP0) return fix(1, 4, KBF, b(l.hc[o.hc].up) + (size_t)(c - UP0) * 4 * STAGE); break;
    case INP: { const int p = c / 48, j = c % 48; return fix(2, p ? 5 : 6, KF8, l.inp + (size_t)(p * 96 + 2 * j) * 6 * STAGE, 6 * STAGE); }
    case OUT: if (c < 128) return fix(1, 4, KF8, l.outw + (size_t)((c & 7) * 16 + (c >> 3)) * 4 * STAGE); break;
    case RTR:
      if (c < 16) return fix(1, 4, KBF, b(l.gate) + (size_t)c * 4 * STAGE);
      if (c < 48) return fix(1, 4, KF8, l.sh1 + (size_t)(c - 16) * 4 * STAGE);
      break;
    case SH2: if (c >= 48 && c < 64) return fix(1, 4, KF8, l.sh2 + (size_t)(c - 48) * 4 * STAGE); break;
    case EX1: {  // (the shared expert's CTAs, 48 .. 63, have 4 stages of its second product between the two expert products: 4 less here)
      const int u = sm.nex * 64, v = u + 64;
      const auto cut = [&](int k) { const int x = k * v / NC - 4 * min(max(k - 48, 0), 16); return min(max(x, 0), u); };
      const int q = cut(c);
      return Plan{EX1, (c == NC - 1 ? u : cut(c + 1)) - q, q, 8, KNV, q & 7, l.ex1, 0};
    }
    case EX2: { const int u = sm.nex * 32, q = c * u / NC; return Plan{EX2, (c + 1) * u / NC - q, q, 2, KNV, q & 1, l.ex2, 0}; }
    default: break;
  }
  return Plan{};
}
DI Plan uplan(const Op& o, const Smem& sm, int c) {  // for the issuing warps
  Plan p = plan(o, sm, c);
  p.type = o.type, p.n = uni(p.n), p.o0 = uni(p.o0), p.per = uni(p.per), p.kind = uni(p.kind), p.in0 = uni(p.in0);
  p.w = reinterpret_cast<const uint8_t*>(uni(reinterpret_cast<uint64_t>(p.w))), p.stride = (int64_t)uni((uint64_t)p.stride);
  return p;
}
// where value k of token t lies in a B operand
DI bf16* bpos(uint8_t* xb, int k, int t) { return reinterpret_cast<bf16*>(xb + (k >> 3) * 128 + t * 16) + (k & 7); }
template <class X> DI void cp16(X* d, const X* s, int lane, int n) {  // a struct's 16-byte words over n threads
  for (int k = lane; k < (int)sizeof(X) / 16; k += n) reinterpret_cast<uint4*>(d)[k] = reinterpret_cast<const uint4*>(s)[k];
}
DI int sf_at(int k, int t) { const int b = (k & 255) >> 4; return (k >> 8) * 256 + (b >> 3) * 128 + t * 16 + ((b >> 2) & 1) * 8 + (b & 3); }  // an e2m1 block's scale
DI uint8_t* bpos8(uint8_t* xb, int k, int t) { return xb + (k >> 4) * 128 + t * 16 + (k & 15); }  // the same, e4m3
DI uint32_t bf2(float a, float b) { const __nv_bfloat162 v = __floats2bfloat162_rn(a, b); return *reinterpret_cast<const uint32_t*>(&v); }
DI float silu(float x) { const float h = 0.5f * x; return h + h * tanh_(h); }

// ------------------------------------------------------------------------------------------------ prologue warps
template <int T>
struct Pro {
  const Args& a;
  Smem& sm;
  const int c, pt, t, lane;
  const uint32_t launch;
  unsigned long long* acc;
  Ring xb;         // B operands built so far
  int defer = -1;  // the layer whose convolution state is still to be written
  DI uint32_t tag(int op) const { return (launch * 8u + a.ops[op].rk) % 255u + 1u; }
  DI unsigned long long* sums(int op) const { return acc + a.ops[op].acc; }
  DI void sync() const { bar_sync(1, 256); }
  DI uint8_t* b_begin() {
    if (xb.n >= 2) mbar_wait(&sm.xe[xb.i], xb.ph ^ 1);
    return sm.xb[xb.i];
  }
  DI void b_done() {
    fence_async();
    mbar_arrive(&sm.xf[xb.i]);
    xb.next(2);
  }
  DI float rms(float ssq) const { return rsqrt_(ssq * (1.0f / (SSQ_S * H)) + a.eps); }
  // N columns (col(i) of 2048) of token t's block output
  template <int N, class F>
  DI void block(const Op& o, F col, float (&v)[N]) const {
    if (o.src == 255) {
      const float sg = a.shared ? sigm(f(a.sgate[t])) : 0.0f;
#pragma unroll
      for (int i = 0; i < N; i++) {
        v[i] = f(a.out[(size_t)t * H + col(i)]);
        if (a.shared) v[i] += sg * f(a.shared[(size_t)t * H + col(i)]);
      }
    } else {
      const unsigned long long* p = sums(o.src) + t * H;
      acc_poll<N>([&](int i) { return p + col(i); }, o.parts, v, ~0u, lane == 0);
#pragma unroll
      for (int i = 0; i < N; i++) v[i] = rb(v[i]);
    }
  }
  // lanes 4 s .. 4 s + 3 (s < ns): the injection logit of stream s0 + s from the down sums of operation op, on every lane of the group
  DI float logit(int op, int s0, int ns) const {
    float x = 0.0f;
    if (lane < 4 * ns) {
      const unsigned long long* p = sums(op) + ((lane & 3) * TM + t) * NROW;
      float v[2];
      acc_poll<2>([&](int i) { return p + (i ? R_SSQ : R_INJ + s0 + (lane >> 2)); }, GPS, v, 0xffffu >> (16 - 4 * ns), lane == 0);
      x = v[0] * rms(v[1]);
    }
    x += __shfl_xor_sync(~0u, x, 1);
    return x + __shfl_xor_sync(~0u, x, 2);
  }

  DI void init() {
    if (t < T) {
      if (c < NDOWN) {
        const uint2 u = *reinterpret_cast<const uint2*>(a.h + (size_t)t * HC * H + (c >> 1) * 128 + lane * 4);
#pragma unroll
        for (int i = 0; i < 4; i++) sm.hs[t][lane * 4 + i] = f(reinterpret_cast<const bf16*>(&u)[i]);
      }
      if (c >= UP0)
#pragma unroll
        for (int s = 0; s < HC; s++) sm.hx[s][t][lane] = f(a.h[(size_t)t * HC * H + s * H + (c - UP0) * 32 + lane]);
    }
    sync();
  }

  // the new state's 128 columns of this CTA, their B operand, injection and norm sums
  DI void hcd(const Op& o, int i) {
    if (c >= NDOWN) return;
    const HcD& w = sm.lay[o.lay].hc[o.hc];
    const int g = c >> 1, m = c & 1, s = g >> 4, k0 = lane * 4;
    uint8_t* b = b_begin();
    if (t < T) {
      const uint2 wu = *reinterpret_cast<const uint2*>(w.norm + g * 128 + k0);
      uint2 wi[HC];
      if (m == 0)
#pragma unroll
        for (int q = 0; q < HC; q++) wi[q] = *reinterpret_cast<const uint2*>(w.inj + (size_t)q * HC * H + g * 128 + k0);
      float blk[4], x[4], ss = 0.0f, iv = 1.0f;
      if (o.prev != 255) iv = 2.0f * sigm(rb(__shfl_sync(~0u, logit(o.prev, s, 1), 0)) * 0.25f);
      else if (a.inj) iv = 2.0f * sigm(f(a.inj[t * HC + s]) * 0.25f);
      block<4>(o, [&](int n) { return (g & 15) * 128 + k0 + n; }, blk);
      ST(pt == 0, i, 1);
#pragma unroll
      for (int n = 0; n < 4; n++) {
        const float v = rb(sm.hs[t][k0 + n] + blk[n] * iv);
        sm.hs[t][k0 + n] = v;
        ss += v * v;
        x[n] = rb(v + v * f(reinterpret_cast<const bf16*>(&wu)[n]));
      }
      *reinterpret_cast<uint2*>(bpos(b, k0, t)) = make_uint2(bf2(x[0], x[1]), bf2(x[2], x[3]));
      if (m == 0) {
        float r[HC];
#pragma unroll
        for (int q = 0; q < HC; q++) {
          const bf16* wq = reinterpret_cast<const bf16*>(&wi[q]);
          r[q] = x[0] * f(wq[0]) + x[1] * f(wq[1]) + x[2] * f(wq[2]) + x[3] * f(wq[3]);
        }
#pragma unroll
        for (int d = 16; d; d >>= 1) {
          ss += __shfl_xor_sync(~0u, ss, d);
#pragma unroll
          for (int q = 0; q < HC; q++) r[q] += __shfl_xor_sync(~0u, r[q], d);
        }
        unsigned long long* p = sums(i) + (s * TM + t) * NROW;
        if (lane < HC) acc_add(p + R_INJ + lane, lane == 0 ? r[0] : lane == 1 ? r[1] : lane == 2 ? r[2] : r[3]);
        if (lane == 4) acc_add(p + R_SSQ, ss * SSQ_S);
      }
      // a complete block output means that every CTA has read the layer's old convolution state: now it can be replaced
      if (defer >= 0) conv_state(sm.lay[defer], defer);
    }
    defer = -1;
    b_done();
  }
  DI void conv_state(const LayD& l, int li) const {
    const int hd = c >> 2, u = c & 3, kh = hd >> 1;
    bf16* C = l.C + (int64_t)sm.slots[li][0] * l.c_slot;
#pragma unroll 1
    for (int idx = t; idx < T + 2; idx += T) {  // T + 2 positions: the last 2 old tokens, the step's
      C[(int64_t)(4096 + hd * 128 + u * 32 + lane) * l.c_ch + (int64_t)idx * l.c_pos] = sm.raw[1 + idx][256 + lane];
      if ((hd & 1) == 0) {
        C[(int64_t)(kh * 128 + u * 32 + lane) * l.c_ch + (int64_t)idx * l.c_pos] = sm.raw[1 + idx][u * 32 + lane];
        C[(int64_t)(2048 + kh * 128 + u * 32 + lane) * l.c_ch + (int64_t)idx * l.c_pos] = sm.raw[1 + idx][128 + u * 32 + lane];
      }
    }
  }

  // the low-rank rows from operation i - 1's sums; this CTA's 32 features of the 4 streams for the gated mix
  DI void hcu(const Op& o, int i) {
    if (c < UP0) return;
    const HcD& w = sm.lay[o.lay].hc[o.hc];
    const int col = (c - UP0) * 32 + lane;
    uint8_t* b = b_begin();
    bf16 wn[HC];
    if (t < T) {
#pragma unroll
      for (int s = 0; s < HC; s++) wn[s] = w.norm[s * H + col];
      float blk[1], iv[HC];
      if (o.prev != 255) {
        const float x = logit(o.prev, 0, HC);
#pragma unroll
        for (int s = 0; s < HC; s++) iv[s] = 2.0f * sigm(rb(__shfl_sync(~0u, x, 4 * s)) * 0.25f);
      } else {
#pragma unroll
        for (int s = 0; s < HC; s++) iv[s] = a.inj ? 2.0f * sigm(f(a.inj[t * HC + s]) * 0.25f) : 1.0f;
      }
      block<1>(o, [&](int) { return col; }, blk);
#pragma unroll
      for (int s = 0; s < HC; s++) sm.hx[s][t][lane] = rb(sm.hx[s][t][lane] + blk[0] * iv[s]);
    }
    // this thread's low-rank row and (4 lanes a token) the streams' sums of squares, which arrive together
    const unsigned long long* dn = sums(i - 1);
    const bool nrm = t < T && lane < HC;
    float p[HC * T + 1];
    acc_poll<HC * T + 1>([&](int n) {
      if (n == HC * T) return nrm ? dn + (lane * TM + t) * NROW + R_SSQ : dn + pt;
      return dn + ((n / T) * TM + n % T) * NROW + pt;
    }, GPS, p, ~0u, lane == 0);
    ST(pt == 0, i, 1);
    if (t < T) {
      const float r = nrm ? rms(p[HC * T]) : 0.0f;
      if (nrm) sm.rr[lane][t] = r;
#pragma unroll
      for (int s = 0; s < HC; s++) {
        const float x = sm.hx[s][t][lane] * __shfl_sync(~0u, r, s);
        sm.xs[s][t][lane] = rb(x + x * f(wn[s]));
      }
    }
    sync();
#pragma unroll
    for (int q = 0; q < T; q++) {
      float v = 0.0f;
#pragma unroll
      for (int s = 0; s < HC; s++) v += p[s * T + q] * sm.rr[s][q];
      *bpos(b, pt, q) = __float2bfloat16(silu(v * (1.0f / HC)));
    }
    b_done();
  }

  // e4m3 codes of N pairs of values at kk(r), kk(r) + 1 of this CTA's K part, with one scale for the token's whole part
  template <int N, class F>
  DI void b_f8(uint8_t* b, F kk, int nr, const float (&x)[2 * N]) {
    float m = 0.0f;
#pragma unroll
    for (int n = 0; n < 2 * N; n++) m = fmaxf(m, fabsf(x[n]));
#if Q4K_REDUX
    m = warp_max(m);
#else
#pragma unroll
    for (int d = 16; d; d >>= 1) m = fmaxf(m, __shfl_xor_sync(~0u, m, d));
#endif
    const float q = m > 0.0f ? 448.0f * rcp_(m) : 1.0f;
#pragma unroll
    for (int r = 0; r < N; r++)
      if (r < nr) *reinterpret_cast<uint16_t*>(bpos8(b, kk(r), t)) = (uint16_t)f8x2(x[2 * r] * q, x[2 * r + 1] * q);
    if (lane == 0) sm.xsc[xb.n & 3][0][t] = m > 0.0f ? m * (1.0f / 448.0f) : 1.0f;
  }

  // in_proj: the mixed block input; b and a (64 rows) here, without the tensor cores
  DI void inp(const Op& o, int i) {
    const LayD& l = sm.lay[o.lay];
    const int p = c / 48, j = c % 48, k0 = kp0(p), nr = p ? 10 : 12;
    uint8_t* b = b_begin();
    if (t < T) {
      uint32_t wb[12], wa[12];
      const auto kk = [&](int r) { return 2 * (lane + 32 * (r < nr ? r : nr - 1)); };
      if (j < 32)
#pragma unroll
        for (int r = 0; r < 12; r++) {
          wb[r] = *reinterpret_cast<const uint32_t*>(l.ba + (size_t)j * H + k0 + kk(r));
          wa[r] = *reinterpret_cast<const uint32_t*>(l.ba + (size_t)(32 + j) * H + k0 + kk(r));
        }
      float y[24], rb_ = 0.0f, ra = 0.0f;
      const uint32_t* yp = a.y + t * H + k0;
      tag_poll<24>([&](int n) { return yp + kk(n >> 1) + (n & 1); }, tag(o.dep), y, ~0u, lane == 0);
      ST(pt == 0, i, 1);
      b_f8<12>(b, kk, nr, y);
      if (j < 32) {
#pragma unroll
        for (int r = 0; r < 12; r++)
          if (r < nr) {
            const bf16 *vb = reinterpret_cast<const bf16*>(&wb[r]), *va = reinterpret_cast<const bf16*>(&wa[r]);
            rb_ += y[2 * r] * f(vb[0]) + y[2 * r + 1] * f(vb[1]);
            ra += y[2 * r] * f(va[0]) + y[2 * r + 1] * f(va[1]);
          }
#pragma unroll
        for (int d = 16; d; d >>= 1) rb_ += __shfl_xor_sync(~0u, rb_, d), ra += __shfl_xor_sync(~0u, ra, d);
        if (lane < 2) tag_put(a.inp + (size_t)(p * TM + t) * (NIN + NBA) + NIN + (lane ? 32 + j : j), lane ? ra : rb_, tag(i));
      }
    }
    b_done();
  }

  // the recurrence of 32 of a value head's 128 rows
  DI void gdn(const Op& o, int i) {
    if (c >= 128) return;
    sync();  // (warps without a token run ahead: the previous layer's window is still being written back from raw)
    const LayD& l = sm.lay[o.lay];
    const int hd = c >> 2, u = c & 3, kh = hd >> 1, vb = hd * 128 + u * 32;
    const auto chan = [&](int n) { return n < 128 ? kh * 128 + n : n < 256 ? 2048 + kh * 128 + n - 128 : 4096 + vb + n - 256; };
    const bf16* C = l.C + (int64_t)sm.slots[o.lay][0] * l.c_slot;
    const bool live = sm.acc_tok > 0 && sm.acc_tok <= T && sm.slots[o.lay][sm.acc_tok > 0 ? (sm.acc_tok - 1) & 7 : 0] > 0;
    if (live)
      for (int n = pt; n < 288; n += 256) {
        bf16 v[3];
#pragma unroll
        for (int p = 0; p < 3; p++) v[p] = C[(int64_t)chan(n) * l.c_ch + (int64_t)(sm.acc_tok - 1 + p) * l.c_pos];
#pragma unroll
        for (int p = 0; p < 3; p++) sm.raw[p][n] = v[p];
      }
    // the step's projections: a thread takes its channels (pt, pt + 256 < 288) of every token, then their convolution
    const uint32_t* in = a.inp;
    constexpr size_t PS = (size_t)TM * (NIN + NBA);
#pragma unroll 1
    for (int n = pt; n < 288; n += 256) {
      const int ch = chan(n);
      const uint2 wu = *reinterpret_cast<const uint2*>(l.conv + (size_t)ch * 4);
      float x[3 * T];
      tag_poll<3 * T>([&](int m) { return in + (m / T) * PS + (size_t)(m % T) * (NIN + NBA) + ch; }, tag(o.dep), x, ~0u, lane == 0);
      ST(n == 0, i, 1);
      const bf16* w = reinterpret_cast<const bf16*>(&wu);
      float h0 = f(sm.raw[0][n]), h1 = f(sm.raw[1][n]), h2 = f(sm.raw[2][n]);
#pragma unroll
      for (int q = 0; q < T; q++) {
        const float v = rb(x[q] + x[q + T] + x[q + 2 * T]);
        sm.raw[q + 3][n] = __float2bfloat16(v);
        const float y = rb(silu(h0 * f(w[0]) + h1 * f(w[1]) + h2 * f(w[2]) + v * f(w[3])));
        (n < 128 ? sm.qn[q] + n : n < 256 ? sm.kn[q] + n - 128 : sm.v[q] + n - 256)[0] = y;
        h0 = h1, h1 = h2, h2 = v;
      }
    }
    if (t < T) {  // gate, decay and step size of the token
      const float gn = f(l.gnorm[u * 32 + lane]);
      const uint32_t* p = in + (size_t)t * (NIN + NBA);
      float x[6];
      tag_poll<6>([&](int m) { return p + (m % 3) * PS + (m < 3 ? 8192 + vb + lane : NIN + (lane & 1) * 32 + hd); }, tag(o.dep), x, ~0u, lane == 0);
      sm.gz[t][lane] = sigm(rb(x[0] + x[1] + x[2])) * gn;
      const float ab = rb(x[3] + x[4] + x[5]);
      if (lane == 0) sm.beta[t] = sigm(ab);
      if (lane == 1) {
        const float z = (ab + l.dt[hd]) * 1.44269504f, sp = z > 28.0f ? z : log2_(1.0f + exp2_(z));  // (softplus, in units of ln 2)
        sm.dec[t] = exp2_(-exp2_(l.alog[hd] * 1.44269504f) * sp);
      }
    }
    sync();
    if (t < T) {
      float4 *q4 = reinterpret_cast<float4*>(sm.qn[t]) + lane, *k4 = reinterpret_cast<float4*>(sm.kn[t]) + lane, q = *q4, k = *k4;
      float sq = q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w, sk = k.x * k.x + k.y * k.y + k.z * k.z + k.w * k.w;
#pragma unroll
      for (int d = 16; d; d >>= 1) sq += __shfl_xor_sync(~0u, sq, d), sk += __shfl_xor_sync(~0u, sk, d);
      sq = rsqrt_(sq + 1e-6f) * a.qscale, sk = rsqrt_(sk + 1e-6f);
      *q4 = make_float4(q.x * sq, q.y * sq, q.z * sq, q.w * sq), *k4 = make_float4(k.x * sk, k.y * sk, k.z * sk, k.w * sk);
    }
    ST(pt == 0, i, 5);
    mbar_wait(&sm.sf, ngdn & 1);
    ST(pt == 0, i, 6);
    sync();
    const int r = pt >> 3, k4 = (pt & 7) * 4;
    const auto at = [&](const float* p, int n) { return *reinterpret_cast<const float4*>(p + n * 32 + k4); };
    float4 s[4];
#pragma unroll
    for (int n = 0; n < 4; n++) s[n] = at(sm.S[r], n);
#pragma unroll 1
    for (int q = 0; q < T; q++) {
      const float dec = sm.dec[q];
      float d, e, z[4];
      float4 k[4], u4[4];
#pragma unroll
      for (int n = 0; n < 4; n++) k[n] = at(sm.kn[q], n), u4[n] = at(sm.qn[q], n);
#pragma unroll
      for (int n = 0; n < 4; n++) {
        s[n].x *= dec, s[n].y *= dec, s[n].z *= dec, s[n].w *= dec;
        z[n] = s[n].x * k[n].x + s[n].y * k[n].y + s[n].z * k[n].z + s[n].w * k[n].w;
      }
      d = (z[0] + z[1]) + (z[2] + z[3]);
#pragma unroll
      for (int x = 4; x; x >>= 1) d += __shfl_xor_sync(~0u, d, x);
      d = (sm.v[q][r] - d) * sm.beta[q];
#pragma unroll
      for (int n = 0; n < 4; n++) {
        s[n].x += k[n].x * d, s[n].y += k[n].y * d, s[n].z += k[n].z * d, s[n].w += k[n].w * d;
        z[n] = s[n].x * u4[n].x + s[n].y * u4[n].y + s[n].z * u4[n].z + s[n].w * u4[n].w;
      }
      e = (z[0] + z[1]) + (z[2] + z[3]);
#pragma unroll
      for (int x = 4; x; x >>= 1) e += __shfl_xor_sync(~0u, e, x);
      if ((pt & 7) == 0) sm.os[q][r] = live ? rb(e) : 0.0f;
      const int slot = sm.slots[o.lay][q];
      if (live && slot > 0) {
        float* S = l.S + (int64_t)slot * l.s_slot + (size_t)(vb + r) * 128 + k4;
#pragma unroll
        for (int n = 0; n < 4; n++) *reinterpret_cast<float4*>(S + n * 32) = s[n];
      }
    }
    mbar_arrive(&sm.se);
    ST(pt == 0, i, 7);
    ngdn++;
    sync();
    if (t < T) {
      const float v = sm.os[t][lane], ss = warp_sum(v * v);
      tag_put(a.core + (size_t)t * 4096 + vb + lane, v * sm.gz[t][lane], tag(i));
      if (lane == 0) tag_put(a.ssq + (t * 32 + hd) * 4 + u, ss, tag(i));
    }
    if (live) defer = o.lay;
  }
  int ngdn = 0;

  DI void outp(const Op& o, int i) {
    if (c >= 128) return;
    const int kp = c & 7;
    uint8_t* b = b_begin();
    if (t < T) {
      float ss = 0.0f, x[16];
      if (lane < 16) {
        float v[1];
        tag_poll<1>([&](int) { return a.ssq + (t * 32 + kp * 4 + (lane >> 2)) * 4 + (lane & 3); }, tag(o.dep), v, 0xffffu, lane == 0);
        ss = v[0];
      }
      ss += __shfl_xor_sync(~0u, ss, 1);
      ss += __shfl_xor_sync(~0u, ss, 2);
      ss = rsqrt_(ss * (1.0f / 128.0f) + a.geps);
      const uint32_t* p = a.core + (size_t)t * 4096 + kp * 512;
      tag_poll<16>([&](int n) { return p + 2 * (lane + 32 * (n >> 1)) + (n & 1); }, tag(o.dep), x, ~0u, lane == 0);
      ST(pt == 0, i, 1);
#pragma unroll
      for (int r = 0; r < 8; r++) {
        const float rs = __shfl_sync(~0u, ss, 4 * (r >> 1));
        x[2 * r] *= rs, x[2 * r + 1] *= rs;
      }
      b_f8<8>(b, [&](int r) { return 2 * (lane + 32 * r); }, 8, x);
    }
    b_done();
  }

  // ---- the experts
  // router (bf16) and the shared expert's first projection (e4m3) on the mixed block input; the shared expert's gate without tensor cores
  DI void rtr(const Op& o, int i) {
    const LayD& l = sm.lay[o.lay];
    const uint32_t* y = a.y + t * H;
    if (c == 48) {
      if (t < T) {
        float v = 0.0f;
#pragma unroll 1
        for (int n = 0; n < 8; n++) {
          float x[8];
          const V8 w = ld8(l.sgate + lane * 8 + 256 * n);
          tag_poll4<2>([&](int m) { return y + lane * 8 + 256 * n + 4 * m; }, tag(o.dep), x, ~0u, lane == 0);
#pragma unroll
          for (int m = 0; m < 8; m++) v += x[m] * f(w.v[m]);
        }
        v = warp_sum(v);
        if (lane == 0) acc_add(sums(i) + t * H + 1280, v);
      }
    } else if (c < 16) {
      uint8_t* b = b_begin();
      if (t < T) {
        float x[8];
        tag_poll4<2>([&](int n) { return y + (c >> 1) * 256 + lane * 8 + 4 * n; }, tag(o.dep), x, ~0u, lane == 0);
        ST(pt == 0, i, 1);
        V8 w;
#pragma unroll
        for (int n = 0; n < 8; n++) w.v[n] = __float2bfloat16(x[n]);
        st8(bpos(b, lane * 8, t), w);
      }
      b_done();
    } else if (c < 48) {
      uint8_t* b = b_begin();
      if (t < T) {
        float x[16];
        tag_poll4<4>([&](int n) { return y + ((c - 16) >> 3) * 512 + lane * 4 + 128 * n; }, tag(o.dep), x, ~0u, lane == 0);
        b_f8<8>(b, [&](int r) { return lane * 4 + 128 * (r >> 1) + 2 * (r & 1); }, 8, x);
      }
      b_done();
    }
  }
  // the shared expert's second projection; its output is added to the routed experts' (operation i + 1's sums)
  DI void sh2(const Op& o, int i) {
    if (c < 48 || c >= 64) return;
    uint8_t* b = b_begin();
    if (t < T) {
      const unsigned long long* p = sums(i - 4) + t * H;
      float v[32], g[1] = {0.0f}, x[16];
      const auto kk = [&](int n) { return lane * 4 + 128 * (n >> 2) + (n & 3); };
      acc_poll<32>([&](int n) { return p + 256 + (n & 16 ? 512 : 0) + kk(n & 15); }, 4, v, ~0u, lane == 0);
      if (lane == 0) acc_poll<1>([&](int) { return p + 1280; }, 1, g, 1u, true);
      const float sg = sigm(__shfl_sync(~0u, g[0], 0));
#pragma unroll
      for (int n = 0; n < 16; n++) x[n] = silu(v[n]) * v[16 + n] * sg;
      b_f8<8>(b, [&](int r) { return kk(2 * r); }, 8, x);
    }
    b_done();
  }
  // the 8 experts of each token and their weights, on one CTA
  DI void top(const Op& o, int i) {
    if (Q4K_TOPALL || c != 64 || t >= T) return;
    uint32_t id[8];
    float lg[8];
    const float s = top8(i - 2, i, id, lg);
    publish(i, id, lg, s);
    ST(lane == 0, i, 2 + t);  // (token 0's is overwritten by the end of the operation)
  }
  DI float top8(int r, int i, uint32_t (&id)[8], float (&lg)[8]) {  // from the sums of operation r; returns 1 / the sum of the weights
    const unsigned long long* p = sums(r) + t * H;
    float v[8];
    uint32_t k[8];
    acc_poll<8>([&](int n) { return p + lane * 8 + n; }, 8, v, ~0u, lane == 0);
    ST(pt == 0, i, 1);
    ST(pt == 32 * (T - 1), i, 0);
#pragma unroll
    for (int n = 0; n < 8; n++) {  // a key that sorts like the value, the column in its last bits
      const uint32_t u = __float_as_uint(v[n]);
      k[n] = ((u & 0x80000000u ? ~u : u | 0x80000000u) & ~255u) | (lane * 8 + n);
    }
    const auto cx = [&](int x, int y) { const uint32_t u = max(k[x], k[y]), w = min(k[x], k[y]); k[x] = u, k[y] = w; };  // descending
    cx(0, 1), cx(2, 3), cx(4, 5), cx(6, 7), cx(0, 2), cx(1, 3), cx(4, 6), cx(5, 7), cx(1, 2), cx(5, 6), cx(0, 4), cx(1, 5), cx(2, 6), cx(3, 7), cx(2, 4), cx(3, 5),
        cx(1, 2), cx(3, 4), cx(5, 6);
#pragma unroll 1
    for (int d = 1; d < 32; d <<= 1) {
      uint32_t o[8];
#pragma unroll
      for (int n = 0; n < 8; n++) o[n] = __shfl_xor_sync(~0u, k[n], d);
#pragma unroll
      for (int n = 0; n < 8; n++) k[n] = max(k[n], o[7 - n]);  // the 8 largest of both lists, a bitonic sequence
      cx(0, 4), cx(1, 5), cx(2, 6), cx(3, 7), cx(0, 2), cx(1, 3), cx(4, 6), cx(5, 7), cx(0, 1), cx(2, 3), cx(4, 5), cx(6, 7);
    }
#pragma unroll
    for (int r = 0; r < 8; r++) {
      const uint32_t u = k[r] & ~255u;
      id[r] = k[r] & 255u;
      lg[r] = __uint_as_float(u & 0x80000000u ? u & 0x7fffffffu : ~u);
    }
    float s = 0.0f;
#pragma unroll
    for (int r = 7; r >= 0; r--) lg[r] = exp2_((lg[r] - lg[0]) * 1.44269504f), s += lg[r];  // (the largest last: the others are relative to it)
    return rcp_(s);
  }
  DI void publish(int i, const uint32_t (&id)[8], const float (&lg)[8], float s) {
    if (lane < 8) {
      float w = 0.0f;
      uint32_t e = 0;
#pragma unroll
      for (int r = 0; r < 8; r++)
        if (lane == r) w = lg[r] * s, e = id[r];
      const unsigned long long x = ((unsigned long long)(launch * 64u + i + 1u) << 32) | (__float_as_uint(w) & ~255u) | e;
      asm volatile("st.relaxed.gpu.global.b64 [%0], %1;" ::"l"(a.routes + t * 8 + lane), "l"(x) : "memory");
    }
  }
  // e2m1 codes of 16 values of token t at K = k, for the static scale gs: value = code x block scale / gs
  DI void b_nv(uint8_t* b, int k, const float (&x)[16], float gs) {
    float am = 0.0f;
#pragma unroll
    for (int q = 0; q < 16; q++) am = fmaxf(am, fabsf(x[q]));
    const uint8_t c8 = (uint8_t)f8code(am * gs * (1.0f / 6.0f));
    const float sc = float(*reinterpret_cast<const __nv_fp8_e4m3*>(&c8)), inv = sc > 0.0f ? gs * rcp_(sc) : 0.0f;
    uint32_t w0 = 0, w1 = 0;
#pragma unroll
    for (int q = 0; q < 4; q++) {
      w0 |= fp4x2(x[2 * q] * inv, x[2 * q + 1] * inv) << (8 * q);
      w1 |= fp4x2(x[8 + 2 * q] * inv, x[9 + 2 * q] * inv) << (8 * q);
    }
    *reinterpret_cast<uint2*>(b + (k >> 5) * 128 + t * 16 + ((k & 31) >> 1)) = make_uint2(w0, w1);
    sm.xs4[xb.i][sf_at(k, t)] = c8;
  }
  DI void exb(const Op& o) {
    uint8_t* b = b_begin();
    if (t < T) {
#pragma unroll 1
      for (int k = lane * 16; k < H; k += 512) {
        float x[16];
        tag_poll4<4>([&](int n) { return a.y + t * H + k + 4 * n; }, tag(o.dep), x, ~0u, lane == 0);
        b_nv(b, k, x, sm.lay[o.lay].gs1);
      }
      if (lane == 0) sm.xsc[xb.n & 3][0][t] = rcp_(sm.lay[o.lay].gs1);
    }
    b_done();
  }
  DI void ex1(const Op& o, int i) {
    // the routes, then the same list of experts on every CTA
    ST(lane == 0, 60, t);
    if (pt < 8) sm.mask[pt] = 0;
    if (pt < 128) reinterpret_cast<int*>(sm.sel)[pt] = -1;
    sync();
    ST(pt == 0, 61, 0);
#if Q4K_TOPALL
    uint32_t e = 0;
    const bool mine = t < T && lane < 8;
    const int rt = t, rk = lane;
    if (t < T) {
      uint32_t id[8];
      float lg[8];
      const float s = top8(i - 3, i, id, lg);
      if (c == 64) publish(i - 1, id, lg, s);  // (for the tests)
      if (mine) {
        float w = 0.0f;
#pragma unroll
        for (int r = 0; r < 8; r++)
          if (lane == r) w = lg[r] * s, e = id[r];
        sm.rw[rt][rk] = __uint_as_float(__float_as_uint(w) & ~255u);
        atomicOr(&sm.mask[e >> 5], 1u << (e & 31));
      }
    }
#else
    const bool mine = pt < 8 * T;
    const int rt = pt >> 3, rk = pt & 7;
    uint32_t e = 0;
    if (pt < 8 * T) {
      const uint32_t want = launch * 64u + (i - 1) + 1u;
      unsigned long long v;
      if (lane == 0) while ((uint32_t)(ld64(a.routes + pt) >> 32) != want) __nanosleep(Q4K_NAP);
      ST(lane == 0, 61, 1 + t);
      __syncwarp(pt < (8 * T & ~31) ? ~0u : (1u << (8 * T & 31)) - 1u);
      do v = ld64(a.routes + pt);
      while ((uint32_t)(v >> 32) != want);
      e = (uint32_t)v & 255u;
      sm.rw[pt >> 3][pt & 7] = __uint_as_float((uint32_t)v & ~255u);
      atomicOr(&sm.mask[e >> 5], 1u << (e & 31));
    }
#endif
    ST(pt == 0, i, 1);
    ST(pt == 32, 61, 3);
    sync();
    ST(pt == 0, 61, 4);
    int d = 0, n = 0;
#pragma unroll
    for (int w = 0; w < 8; w++) {
      const uint32_t m = sm.mask[w];
      n += __popc(m);
      if (w < (int)(e >> 5)) d += __popc(m);
      else if (w == (int)(e >> 5)) d += __popc(m & ((1u << (e & 31)) - 1u));
    }
    if (mine) sm.eid[d] = (uint8_t)e, sm.sel[d][rt] = (int8_t)rk;
    if (pt == 0) sm.nex = n;
    TR(pt == 0, 6, n);
    if (pt == 0 && c == 0) {  // statistics: distinct experts, expert steps
      asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(a.count + 2), "l"((unsigned long long)n) : "memory");
      asm volatile("red.relaxed.gpu.global.add.u64 [%0], 1;" ::"l"(a.count + 3) : "memory");
    }
    sync();
    if (pt == 0) mbar_arrive(&sm.rt);
  }
  DI void ex2(const Op& o, int i) {
    uint8_t* b = b_begin();
    const Plan p = plan(o, sm, c);
    const int d0 = p.o0 >> 5, d1 = (p.o0 + p.n - 1) >> 5;
    const float gs2 = sm.lay[o.lay].gs2;
    if (lane == 0 && t < T) sm.xsc[xb.n & 3][0][t] = sm.xsc[xb.n & 3][1][t] = rcp_(gs2);
    if (t < T)
#pragma unroll 1
      for (int e = 0; e < 2; e++) {
        const int d = d0 + e, k = d <= d1 ? sm.sel[d][t] : -1;
        if (k < 0) continue;
        const unsigned long long* q = sums(i - 2) + (size_t)(t * 8 + k) * 1024 + lane * 16;
        float v[32], x[16];
#if Q4K_REP  // a sum's 1024 rows arrive as 32 groups of 32 (one per writing warp): every lane watches one group, then all rows are read once
        while (((uint32_t)ld64(q - lane * 16 + lane * 32) & 255u) != 8u) __nanosleep(Q4K_NAP * Q4K_REP);
        __syncwarp();
#endif
        acc_poll<32, !Q4K_REP>([&](int n) { return q + (n & 15) + (n & 16 ? 512 : 0); }, 8, v, ~0u, lane == 0);
        ST(pt == 0, i, 1);
#pragma unroll
        for (int n = 0; n < 16; n++) x[n] = silu(v[n]) * v[16 + n];
        b_nv(b, e * 512 + lane * 16, x, gs2);
      }
    b_done();
  }

  DI void finish() {
    if (t < T) {
      if (c < NDOWN && a.h_out) {
        const int k = (c & 1) * 64 + lane * 2;
        *reinterpret_cast<uint32_t*>(a.h_out + (size_t)t * HC * H + (c >> 1) * 128 + k) = bf2(sm.hs[t][k], sm.hs[t][k + 1]);
      }
      if (c == NC - 1 && a.inj_out) {
        const float x = logit(a.nops - 2, 0, HC);
        if (lane < 4 * HC && (lane & 3) == 0) a.inj_out[t * HC + (lane >> 2)] = __float2bfloat16(x);
      }
    }
  }
};

// ------------------------------------------------------------------------------------------------ epilogue warps
template <int T>
DI void epilogue(const Args& a, Smem& sm, int c, int warp, int lane, uint32_t launch, unsigned long long* acc) {
  Ring seg, rt;
  int nb = 0;  // B operands used
  const int r = warp * 32 + lane;
#pragma unroll 1
  for (int i = 0; i < a.nops; i++) {
    const Op o = a.ops[i];
    TR(r == 0, 2, i);
    if (o.type == EX1) mbar_wait(&sm.rt, rt.n++ & 1);
    const Plan p = plan(o, sm, c);
    const LayD& l = sm.lay[o.lay];
    const uint32_t tg = (launch * 8u + o.rk) % 255u + 1u;
    unsigned long long* sums = acc + o.acc;
    Step w_;
#pragma unroll 1
    for (w_.start(p); w_.st < p.n;) {
      const int run = w_.run(p), q = p.o0 + w_.st, s = w_.seg;
      w_.go(p, run);
      float ws = 1.0f;
      if (o.type == INP) ws = l.inp_s[(c / 48) * NIN + (2 * (c % 48) + s) * 128 + r];
      else if (o.type == OUT) ws = l.out_s[(c & 7) * H + (c >> 3) * 128 + r];
      else if (o.type == RTR && c >= 16) ws = l.sh1_s[((c - 16) >> 3) * 1024 + ((c - 16) & 7) * 128 + r];
      else if (o.type == SH2) ws = l.sh2_s[(c - 48) * 128 + r];
      else if (o.type == EX1) ws = l.ex1_s[sm.eid[q >> 6]];
      else if (o.type == EX2) ws = l.ex2_s[sm.eid[q >> 5]];
      mbar_wait(&sm.df[seg.i], seg.ph);
      ST(r == 0, i, 3);
      ST(r == 0 && w_.st == run, i, 7);
      tc_after();
      float v[8];
      tc_ld8(sm.tmem + seg.i * 8 + ((warp * 32) << 16), v);
      tc_before();
      mbar_arrive(&sm.de[seg.i]);
      seg.next(2);
      if (p.kind != KBF) {
        const int e = o.type == EX2 ? (q >> 5) - (p.o0 >> 5) : 0;
#pragma unroll
        for (int t = 0; t < T; t++) v[t] *= ws * sm.xsc[nb & 3][e][t];
      }
      if (o.type == INP) {
        uint32_t* w = a.inp + (size_t)(c / 48) * TM * (NIN + NBA) + (2 * (c % 48) + s) * 128 + r;
#pragma unroll
        for (int t = 0; t < T; t++) tag_put(w + (size_t)t * (NIN + NBA), v[t], tg);
      } else if (o.type != HCU) {
        unsigned long long* w = sums;  // token 0's word, the tokens' distance
        int dist = H, n = 1, d = -1;
        switch (o.type) {
          case HCD: w += (c >> 5) * TM * NROW + (c & 1) * 128, dist = NROW; break;
          case OUT: w += (c >> 3) * 128; break;
          case RTR: w += c < 16 ? (c & 1) * 128 : 256 + ((c - 16) & 7) * 128; break;
          case SH2: w = acc + a.ops[i + 1].acc + (c - 48) * 128; break;
          case EX1: w += ((q >> 3) & 7) * 128, dist = 8 * 1024, n = run, d = q >> 6; break;
          default: w += ((q >> 1) & 15) * 128, n = run, d = q >> 5; break;  // EX2
        }
        w += r;
#pragma unroll
        for (int t = 0; t < T; t++) {
          const int k = d >= 0 ? sm.sel[d][t] : 0;
          if (k < 0) continue;
          float x = v[t];
          int64_t at = (int64_t)t * dist;
          if (o.type == EX1) at += k * 1024;
          if (o.type == EX2) x *= sm.rw[t][k];
          acc_add_n(w + at, x, n);
        }
      } else {  // the gated mix: warp = stream
#pragma unroll
        for (int t = 0; t < T; t++) sm.mix[warp][t][lane] = sigm(v[t]) * sm.xs[warp][t][lane];
        bar_sync(2, 128);
        const int col = (c - UP0) * 32 + lane;
#pragma unroll
        for (int e = 0; e < 2; e++) {
          const int t = warp + 4 * e;
          if (t < T) {
            const float y = (sm.mix[0][t][lane] + sm.mix[1][t][lane] + sm.mix[2][t][lane] + sm.mix[3][t][lane]) * 0.25f;
            if (i == a.nops - 1) a.y_out[(size_t)t * H + col] = __float2bfloat16(y);
            else tag_put(a.y + t * H + col, rb(y), tg);
          }
        }
        bar_sync(2, 128);
      }
    }
    if (p.n || o.type == EX1) {
      nb++;
      ST(r == 0, i, 4);
    }
  }
}

template <int T>
__global__ void __launch_bounds__(512, 1) mk(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t rawsm[];
  Smem& sm = *reinterpret_cast<Smem*>(rawsm);
  const int th = threadIdx.x, lane = th & 31, c = blockIdx.x;
  const int warp = uni(th >> 5);  // (known to be uniform: the role branches then do not count as divergent)
  if (th == 0) {
#pragma unroll 1
    for (int i = 0; i < NS; i++) mbar_init(&sm.full[i], 1), mbar_init(&sm.empty[i], 1);
#pragma unroll
    for (int i = 0; i < 2; i++) mbar_init(&sm.xf[i], 256), mbar_init(&sm.xe[i], 1), mbar_init(&sm.df[i], 1), mbar_init(&sm.de[i], 128);
    mbar_init(&sm.sf, 1), mbar_init(&sm.se, 256), mbar_init(&sm.sl, 1), mbar_init(&sm.rt, 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
#pragma unroll 1
  for (int k = th; k < (int)(a.nlay * sizeof(LayD) / 16); k += 512) reinterpret_cast<uint4*>(sm.lay)[k] = reinterpret_cast<const uint4*>(a.lay)[k];
  __syncthreads();

  if (warp == 4) {  // ---- weight stream, from before the previous kernel's end (the whole warp runs, one elected lane issues)
    const int issue = elect_lane();
    const uint64_t once = uni(evict_first()), keep = uni(evict_normal());
    const uint32_t ring0 = uni(sa(sm.ring[0])), full0 = uni(sa(sm.full)), empty0 = uni(sa(sm.empty));
    Ring r;
    int ng = 0, nr = 0;
#pragma unroll 1
    for (int i = 0; i < a.nops; i++) {
      const Op o = a.ops[i];
      TR(lane == 0, 3, i);
      if (o.type == EX1) mbar_wait(&sm.rt, nr++ & 1);
      const Plan p = uplan(o, sm, c);
      const uint32_t bytes = p.bytes();
      Step w;
#pragma unroll 1
      for (w.start(p); w.st < p.n;) {
        uint64_t src = uni(reinterpret_cast<uint64_t>(w.at(p, sm)));
        const int run = w.run(p);
        w.go(p, run);
#pragma unroll 1
        for (int k = 0; k < run; k++, src += bytes) {  // a segment's stages follow each other in memory
          if (r.n >= NS) mbar_wait_at(empty0 + r.i * 8, r.ph ^ 1);
          mbar_expect_if(full0 + r.i * 8, bytes, issue);
          bulk_load_if(ring0 + r.i * NVS, src, bytes, full0 + r.i * 8, once, issue);
          r.next(NS);
        }
        ST(lane == 0 && o.type == EX1 && nr == 1 && w.st == run, 63, 0);
        ST(lane == 0 && o.type == EX1 && nr == 1, 63, 2);
      }
      if (o.type == GDN && c < 128) {
        if (ng) mbar_wait(&sm.se, (ng - 1) & 1);
        else mbar_wait(&sm.sl, 0);
        const LayD& l = sm.lay[o.lay];
        const int slot = sm.acc_tok > 0 && sm.acc_tok <= T ? sm.slots[o.lay][sm.acc_tok - 1] : 0;
        mbar_expect_if(uni(sa(&sm.sf)), sizeof(sm.S), issue);
        bulk_load_if(uni(sa(sm.S)), uni(reinterpret_cast<uint64_t>(l.S + (int64_t)slot * l.s_slot + (size_t)((c >> 2) * 128 + (c & 3) * 32) * 128)), sizeof(sm.S), uni(sa(&sm.sf)), keep,
                     issue);
        ng++;
      }
    }
  } else if (warp == 5) {  // ---- tensor core issue
    bar_sync(3, 160);
    // Per operation: while its operand is being built, landed stages (of this and later operations) move on to tensor memory, so the stream's
    // look-ahead is the ring plus NPARK stages; then the parked stages, then the rest straight from the ring, in loops that only issue.
    // One elected lane issues everything, so copies and products execute in this order and the parking slots need no barrier.
    const int issue = elect_lane();
    const uint32_t tm = uni(sm.tmem), ring0 = uni(sa(sm.ring[0])), xb0 = uni(sa(sm.xb[0])), xs0 = uni(sa(sm.xs4[0])), full0 = uni(sa(sm.full)), empty0 = uni(sa(sm.empty));
    const uint32_t df0 = uni(sa(sm.df)), de0 = uni(sa(sm.de)), xf0 = uni(sa(sm.xf)), xe0 = uni(sa(sm.xe));
    const auto test = [&](uint32_t b, uint32_t ph) { return (bool)__all_sync(~0u, mbar_test_at(b, ph)); };
    Ring r, xb, seg;
    uint32_t avail = 0, cs = 0, ms = 0;  // stages parked and not used, the next slots to fill and to use
    int ci = -1, left = 0, ckind = 0;    // the operation whose stages are being parked: its stages still to come, their kind
    int nr = 0;                          // expert steps reached by the products
    bool held = false;                   // the parking has reached an expert step whose routes are not known yet
    const auto park_next = [&]() {       // the next operation with stages here
      while (!left && !held && ci + 1 < a.nops) {
        if (a.ops[ci + 1].type == EX1) { held = true; return; }
        const Plan p = uplan(a.ops[++ci], sm, c);
        left = p.n, ckind = p.kind;
      }
    };
#pragma unroll 1
    for (int i = 0; i < a.nops; i++) {
      TR(lane == 0, 4, i);
      if (a.ops[i].type == EX1) mbar_wait(&sm.rt, nr++ & 1);
      const Plan p = uplan(a.ops[i], sm, c);
      if (ci < i) ci = i, left = p.n, ckind = p.kind, held = false;  // (its stages have not been looked at: its routes were not known, or no wait)
      if (!p.n && a.ops[i].type != EX1) continue;
      const uint32_t xf = xf0 + xb.i * 8;
      while (!test(xf, xb.ph)) {
        if (!left) park_next();
        if (!left || avail >= NPARK || !test(full0 + r.i * 8, r.ph)) continue;
        tc_after();
        const uint32_t ta = tm + PARK0 + cs * PCOLS, s_ = ring0 + r.i * NVS;
#pragma unroll
        for (int q = 0; q < 4; q++) tc_cp_a(ta + 8 * q, desc_a(s_ + q * A_STEP), issue);
        if (ckind == KNV)
#pragma unroll
          for (int q = 0; q < 4; q++) tc_cp_sf(ta + 32 + 4 * q, s_ + STAGE + 512 * q, issue);
        tc_commit_at(empty0 + r.i * 8, issue);
        r.next(NS);
        avail++, left--;
        cs = cs + 1 == NPARK ? 0 : cs + 1;
      }
      tc_after();
      const uint32_t bb = xb0 + xb.i * sizeof(sm.xb[0]), bs = xs0 + xb.i * sizeof(sm.xs4[0]), sc = tm + 16;
      Step w;
      bool seg_first = true;
      (void)seg_first;
#pragma unroll 1
      for (w.start(p); w.st < p.n;) {
        if (seg.n >= 2) mbar_wait_at(de0 + seg.i * 8, seg.ph ^ 1), tc_after();
        const uint32_t d = tm + seg.i * 8;
        int run = w.run(p);
        const int ch = w.chunk(p);
        uint32_t b = bb + ch * 1024, sf = bs + ch * 256, acc = 0;
        w.go(p, run);
        const auto products = [&]<bool TS>(uint32_t ta, uint32_t al, uint32_t sfa) {  // one stage
          if (p.kind == KNV) {
            tc_cp_sf(sc, sf, issue);
            tc_cp_sf(sc + 4, sf + 128, issue);
            if constexpr (!TS)
#pragma unroll
              for (int q = 0; q < 4; q++) tc_cp_sf(sfa + 4 * q, al + STAGE + 512 * q, issue);
#pragma unroll
            for (int q = 0; q < 4; q++) tc_mma<KNV, TS>(d, TS ? ta + 8 * q : 0, desc_a(al + q * A_STEP), desc_b(b + q * B_STEP), sfa + 4 * q, sc + 2 * q, acc | q, issue);
          } else if (p.kind == KF8) {
#pragma unroll
            for (int q = 0; q < 4; q++) tc_mma<KF8, TS>(d, TS ? ta + 8 * q : 0, desc_a(al + q * A_STEP), desc_b(b + q * B_STEP), 0, 0, acc | q, issue);
          } else {
#pragma unroll
            for (int q = 0; q < 4; q++) tc_mma<KBF, TS>(d, TS ? ta + 8 * q : 0, desc_a(al + q * A_STEP), desc_b(b + q * B_STEP), 0, 0, acc | q, issue);
          }
          b += 1024, sf += 256, acc = 1;
        };
#pragma unroll 1
        for (; run && avail; run--, avail--) {
          const uint32_t ta = tm + PARK0 + ms * PCOLS;
          products.template operator()<true>(ta, 0u, ta + 32);
          ms = ms + 1 == NPARK ? 0 : ms + 1;
        }
#pragma unroll 1
        for (; run; run--, left--) {
          mbar_wait_at(full0 + r.i * 8, r.ph);
          tc_after();
          products.template operator()<false>(0u, ring0 + r.i * NVS, tm + PARK0 + PCOLS * NPARK);  // (its scales: columns past the parked stages)
          tc_commit_at(empty0 + r.i * 8, issue);
          r.next(NS);
        }
        tc_commit_at(df0 + seg.i * 8, issue);
        ST(lane == 0 && a.ops[i].type != GDN && seg_first, i, 5);
        ST(lane == 0 && a.ops[i].type != GDN, i, 6);
        seg_first = false;
        seg.next(2);
      }
      tc_commit_at(xe0 + xb.i * 8, issue);
      xb.next(2);
    }
  } else {
    cudaGridDependencySynchronize();
    const unsigned long long n = ld64(a.count) / NC;
    unsigned long long *acc = a.acc + (n & 1) * a.nacc, *other = a.acc + ((n & 1) ^ 1) * a.nacc;
    const uint32_t launch = (uint32_t)n;
    if (warp < 4) {
      if (warp == 0) tc_alloc(&sm.tmem, TCOLS);
      bar_sync(3, 160);
      epilogue<T>(a, sm, c, warp, lane, launch, acc);
    } else if (warp < 8) {  // ---- the next launch's sums, clean
      const int z = c * 64 + th - 192;
#pragma unroll 1
      for (int k = z; k < a.nacc / 2; k += NC * 64) reinterpret_cast<uint4*>(other)[k] = make_uint4(0, 0, 0, 0);
#ifdef Q4K_BLOAT  // (a test: Q4K_BLOAT instructions that go through the instruction cache over and over)
      float bl = (float)lane;
#pragma unroll 1
      for (int n = 0; n < Q4K_BLOATN; n++) {
#pragma unroll
        for (int k = 0; k < Q4K_BLOAT; k++) bl = bl * 1.0001f + (float)(k * 3 + 1);
        __nanosleep(Q4K_BLOATNAP);
      }
      if (bl == 12345.0f) a.count[9] = 1;
#endif
#ifdef Q4K_WARM  // this launch's sums, kept in L2: they were cleared a launch ago, and the weights of that launch have gone through L2 since
#pragma unroll 1
      for (int n = 0; n < Q4K_WARM; n++) {
        for (int k = z * 4; k < a.nacc; k += NC * 64 * 4) (void)ld64(acc + k);  // one word in 32 bytes
        if (n + 1 < Q4K_WARM) __nanosleep(10000);
      }
#endif
    } else {
      const int pt = th - 256;
      if (pt == 0) sm.acc_tok = a.accepted ? *a.accepted : 0;
#pragma unroll 1
      for (int k = pt; k < a.nlay * TM; k += 256) sm.slots[k / TM][k % TM] = sm.lay[k / TM].slots && k % TM < T ? sm.lay[k / TM].slots[k % TM] : 0;
      if (pt == 0) sm.t0 = (uint32_t)clock();
      bar_sync(1, 256);
      if (pt == 0) mbar_arrive(&sm.sl);
      Pro<T> p{a, sm, c, pt, pt >> 5, lane, launch, acc};
      p.init();
#pragma unroll 1
      for (int i = 0; i < a.nops; i++) {
        const Op o = a.ops[i];
        ST(pt == 0, i, 0);
        TR(pt == 0, 0, i);
        TR(pt == 32 * (T - 1), 1, i);
        switch (o.type) {
          case HCD: p.hcd(o, i); break;
          case HCU: p.hcu(o, i); break;
          case INP: p.inp(o, i); break;
          case GDN: p.gdn(o, i); break;
          case OUT: p.outp(o, i); break;
          case RTR: p.rtr(o, i); break;
          case SH2: p.sh2(o, i); break;
          case TOP: p.top(o, i); break;
          case EXB: p.exb(o); break;
          case EX1: p.ex1(o, i); break;
          case EX2: p.ex2(o, i); break;
        }
        ST(pt == 0, i, 2);
      }
      p.finish();
    }
  }
  tc_before();
  __syncthreads();
  tc_after();
  if (warp == 0) tc_free(sm.tmem, TCOLS);
  TR(th == 0, 5, 98);
  if (th == 0) asm volatile("red.relaxed.gpu.global.add.u64 [%0], 1;" ::"l"(a.count) : "memory");
}

template <int T>
int launch(cudaStream_t stream, const Args& a) {
  static const cudaError_t set = cudaFuncSetAttribute(mk<T>, cudaFuncAttributeMaxDynamicSharedMemorySize, sizeof(Smem));
  if (set != cudaSuccess) return (int)set;
  cudaLaunchAttribute at[1];
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization;
  at[0].val.programmaticStreamSerializationAllowed = 1;
  cudaLaunchConfig_t c{};
  c.gridDim = dim3(NC); c.blockDim = dim3(512); c.dynamicSmemBytes = sizeof(Smem); c.stream = stream; c.attrs = at; c.numAttrs = 1;
  return (int)cudaLaunchKernelEx(&c, mk<T>, a);
}
}  // namespace

extern "C" int q4k_sizes(int* o) { o[0] = sizeof(Args), o[1] = sizeof(LayD), o[2] = sizeof(Smem), o[3] = NC, o[4] = sizeof(Op); return 0; }
extern "C" int q4k_mk(void* stream, const void* args) {
  const Args& a = *reinterpret_cast<const Args*>(args);
  switch (a.T) {
#define C(T) case T: return launch<T>((cudaStream_t)stream, a);
    Q4K_TS
#undef C
  }
  return -1;
}
