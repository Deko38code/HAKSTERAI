// Muse Glimmer 1.5 decode, T <= 16 tokens of one request: one launch runs a list of steps (Args::ops) with one CTA per SM, from the
// attention output of layer l to the attention inputs of layer l + 1 (or from the embeddings to layer 0's). Attention itself is not here.
//
// Every product runs on the tensor cores as NVFP4 x NVFP4 (tcgen05 kind::mxf4nvf4, block 16), M = 128 weight rows per tile, K = 256 per
// stage: the MLP's activations are NVFP4 with static scales (N = 16 columns, one per token); a bf16 activation is the sum of 4 NVFP4
// pieces, each with its own global scale (N = 64 columns: piece * 16 + token), which is exact to ~1e-4 (bf16 rounding is ~2e-3).
// Each product's (tile, stage) units are split evenly over the CTAs in tile-major order; partial sums go to fp32 rows in global memory
// (red.add) and a counter per product, or per tile when a tile's sums are finished by the CTA that completes them (silu x up -> the down
// projection's operand; q / k norms, rope, KV cache, the output gate). The per-token steps (norms, residual, the pieces) run on CTA t.
//
// Warps: 0 weight stream (runs ahead through every product of the launch), 1 operand stream (B slices from global memory, each after its
// producer's counter), 2 tensor core issue, 4-7 epilogue (tensor memory lanes), 8-15 the per-token steps.
#include "dev.cuh"
using namespace q4;

#ifndef GLK_RF
#define GLK_RF 2  // the operand stream's proxy fence: 0 none, 1 after each wait, 2 before every copy
#endif
#ifndef GLK_WF
#define GLK_WF 1  // writers' proxy fences
#endif
#ifndef GLK_NS
#define GLK_NS 7
#endif
namespace {
constexpr int H = 6656, FF = 19968, NH = 32, NKV = 2, HD = 128, QD = NH * HD, QKVG = 2 * QD + 2 * NKV * HD;
constexpr int TM = 16, NS = GLK_NS;
constexpr int SA = 16384 + 2048, B16 = 2 * 1024 + 2048, B64 = 8 * 1024 + 2048, STAGE = SA + B64;  // a stage: weights, then the B slice
enum Type : int { N0, QO, GO, N1, GU, GD, N2, GQ };
enum : int { C_QO, C_GO, C_N1, C_GD, C_N2, C_DONE, C_G = 8, C_D = C_G + FF / 64, C_Q = C_D + FF / 256, NCNT = C_Q + QKVG / 128 };

struct Lay {
  const uint8_t *wo, *wgu, *wd, *wq;    // packed NVFP4 stages [M / 128][K / 256][SA]; gate_up's tiles: 64 gate rows, then the same 64 up rows
  const float *so, *sgu, *sd, *sq;      // per output row: the weights' global scale (x the activation's, for the MLP)
  const float *npa, *npf, *npo, *nin;   // (1 + w): after attention, before / after the MLP, before attention
  bf16 *kc, *vc, *aux;                  // the layer's KV cache; a copy of its output (or null)
  float gu_gs, d_gs;                    // the MLP activations' static scales (1 / input scale)
  int rope;
};
struct Args {
  const Lay* lays;
  int nops, T;
  int ops[8][3];                        // type, layer, last (N2: the final norm follows)
  const bf16 *attn, *emb;               // [T][QD] attention output; [T][H] embeddings (N0)
  float* gate;                          // [T][QD] the output gate before the sigmoid (GQ -> QO)
  bf16 *h, *out, *q;                    // [T][H] residual stream; [T][H] the final norm's output; [T][QD] queries
  const float *fnorm, *qn, *kn, *cs;    // final norm (1 + w); q / k norm weights [HD]; rope [pos][cos 64 | sin 64]
  const int64_t *pos, *slot;            // [T]
  int64_t kv_sb, kv_sp, kv_sh;          // KV cache strides (elements): block, position, head
  int kv_bs;
  float eps;
  float *yo, *yg, *yd, *yq, *pinv;      // sums [T][M] (zero between uses); the pieces' 1 / scale [2][4][16]
  uint8_t *bo, *bgu, *bd, *bq;          // B operands [K / 256][B16 or B64]
  uint32_t* cnt;                        // [NCNT], zero between launches
  unsigned long long* prof;             // (or null) global timer: [CTA][40]: 0 start; per step s, 1 + 4 s: operand ready, products issued,
                                        // sums out, per-token step done
};
struct Gm {
  const uint8_t* w;
  const float* ws;
  const uint8_t* b;
  float* y;
  int M, K, N, KS, bsz, u0, u1;
};
DI bool is_gemm(int t) { return t == GO || t == GU || t == GD || t == GQ; }
DI Gm gemm(const Args& a, int type, const Lay& L, int c, int nc) {
  Gm g;
  if (type == GO) g = Gm{L.wo, L.so, a.bo, a.yo, H, QD, 64};
  else if (type == GU) g = Gm{L.wgu, L.sgu, a.bgu, a.yg, 2 * FF, H, 16};
  else if (type == GD) g = Gm{L.wd, L.sd, a.bd, a.yd, H, FF, 16};
  else g = Gm{L.wq, L.sq, a.bq, a.yq, QKVG, H, 64};
  g.KS = g.K / 256, g.bsz = g.N == 64 ? B64 : B16;
  const int U = g.M / 128 * g.KS;
  g.u0 = (int)((long long)U * c / nc), g.u1 = (int)((long long)U * (c + 1) / nc);
  return g;
}
constexpr uint32_t U_GO = H / 128 * (QD / 256), U_GD = H / 128 * (FF / 256);

struct Ring {
  uint32_t n = 0, i = 0, ph = 0;
  DI void next() { n++; if (++i == NS) i = 0, ph ^= 1; }
};
struct Sm {
  alignas(8) uint64_t full[NS], empty[NS], af[2], ae[2];
  uint32_t tmem, last;
  float red[8], pi[64];
};

DI void stamp(const Args& a, int k) {
  if (a.prof) {
    unsigned long long t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    a.prof[blockIdx.x * 40 + k] = t;
  }
}
DI void stamp2(const Args& a, int seg, int k) {  // epilogue segments: [CTA][8 segments][8]
  if (a.prof && seg < 8) {
    unsigned long long t;
    asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)::"memory");
    a.prof[gridDim.x * 40 + blockIdx.x * 64 + seg * 8 + k] = t;
  }
}
DI bool has(const Args& a, int type) {  // (a producer outside the launch ran before it)
  for (int s = 0; s < a.nops; s++)
    if (a.ops[s][0] == type) return true;
  return false;
}
DI uint32_t ld_acq(const uint32_t* p) {
  uint32_t v;
  asm volatile("ld.acquire.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI void wait_ge(const uint32_t* p, uint32_t v) {  // (polls without acquire: an acquire load empties the SM's L1 every time)
  while ((int)(ld_relaxed(p) - v) < 0) __nanosleep(20);
  ld_acq(p);
}
DI void fence_pa() { if (GLK_WF) asm volatile("fence.proxy.async.global;" ::: "memory"); }
DI void fence_rd() { asm volatile("fence.proxy.async.global;" ::: "memory"); }
DI void signal(uint32_t* p, uint32_t v) {  // (after a barrier of the threads whose writes it publishes: release is cumulative)
  asm volatile("red.release.gpu.global.add.u32 [%0], %1;" ::"l"(p), "r"(v) : "memory");
}
DI uint32_t atom_add(uint32_t* p, uint32_t v) {
  uint32_t o;
  asm volatile("atom.acq_rel.gpu.global.add.u32 %0, [%1], %2;" : "=r"(o) : "l"(p), "r"(v) : "memory");
  return o;
}
DI float e4m3f(uint32_t c) { const uint8_t b = (uint8_t)c; return float(*reinterpret_cast<const __nv_fp8_e4m3*>(&b)); }
DI float2 e2m1x2f(uint32_t byte) {  // (low nibble, high nibble)
  uint32_t h;
  asm("{\n .reg .b8 b;\n cvt.u8.u32 b, %1;\n cvt.rn.f16x2.e2m1x2 %0, b;\n}" : "=r"(h) : "r"(byte));
  return __half22float2(*reinterpret_cast<const __half2*>(&h));
}
DI float4 ldcg4(const float* p) { return __ldcg(reinterpret_cast<const float4*>(p)); }
DI void stcg4(float* p, float4 v) { __stcg(reinterpret_cast<float4*>(p), v); }
// 16 values of row n of a B operand at block bl (0 .. 15) of a stage with `cols` rows: e2m1 codes and their e4m3 scale
DI void bput(uint8_t* st, int cols, int n, int bl, uint32_t w0, uint32_t w1, uint32_t c8) {
  *reinterpret_cast<uint2*>(st + (n >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (n & 7) * 16 + (bl & 1) * 8) = make_uint2(w0, w1);
  st[cols * 128 + (bl >> 2) * 512 + (n & 31) * 16 + (n >> 5) * 4 + (bl & 3)] = (uint8_t)c8;
}
// e2m1 codes of x * inv; the values they stand for (x inv), when dq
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
  const uint32_t c8 = f8code(am * gs * (1.0f / 6.0f));
  const float sc = e4m3f(c8), inv = sc > 0.0f ? gs / sc : 0.0f;
  uint32_t w0, w1;
  float dq[16];
  codes<false>(x, inv, w0, w1, dq);
  bput(st, 16, n, bl, w0, w1, c8);
}

// ------------------------------------------------------------------------------------------------ per-token steps (warps 8-15)
DI float bred(float v, float* s, bool mx) {
  v = mx ? warp_max(fabsf(v)) : warp_sum(v);
  const int w = (threadIdx.x >> 5) - 8;
  bar_sync(2, 256);
  if ((threadIdx.x & 31) == 0) s[w] = v;
  bar_sync(2, 256);
  float r = s[0];
#pragma unroll
  for (int i = 1; i < 8; i++) r = mx ? fmaxf(r, s[i]) : r + s[i];
  return r;
}
// thread i: blocks i and i + 256 (i < 160) of a row of H (416 blocks of 16)
constexpr int NB = 2;
DI bool okb(int i, int j) { return j == 0 || i < H / 16 - 256; }
DI int blk(int i, int j) { return i + 256 * j; }
// a bf16 activation as 4 NVFP4 pieces into B (cols 64: piece p, token t -> p * 16 + t); their 1 / scale to pinv[p * 16 + t]
template <int N>
DI void pieces(float (&x)[N][16], int i, int t, int nblk, uint8_t* B, float* pinv, float* red) {
  float am = 0.0f;
#pragma unroll
  for (int j = 0; j < N; j++)
    if (blk(i, j) < nblk)
#pragma unroll
      for (int k = 0; k < 16; k++) am = fmaxf(am, fabsf(x[j][k]));
  am = bred(am, red, true);
  float gs = am > 0.0f ? 64.0f * 6.0f / am : 1.0f;
#pragma unroll 1
  for (int p = 0; p < 4; p++, gs *= 8.0f) {
#pragma unroll
    for (int j = 0; j < N; j++) {
      const int b = blk(i, j);
      if (b >= nblk) continue;
      float bm = 0.0f;
#pragma unroll
      for (int k = 0; k < 16; k++) bm = fmaxf(bm, fabsf(x[j][k]));
      const float s = bm * gs * (1.0f / 6.0f);
      uint32_t c8 = f8code(s);
      float sc = e4m3f(c8);
      if (sc < s && c8 < 0x7Eu) c8++, sc = e4m3f(c8);  // rounded up: no code saturates, the rest stays below a scale
      const float inv = sc > 0.0f ? gs / sc : 0.0f, back = sc / gs;
      uint32_t w0, w1;
      float dq[16];
      codes<true>(x[j], inv, w0, w1, dq);
#pragma unroll
      for (int k = 0; k < 16; k++) x[j][k] -= dq[k] * back;
      bput(B + (b >> 4) * B64, 64, p * 16 + t, b & 15, w0, w1, c8);
    }
    if (i == 0) pinv[p * 16 + t] = 1.0f / gs;
  }
}
// x = the token's row of sums (zeroed after), as bf16 (the product's output)
DI void take(float* y, int i, float (&x)[NB][16]) {
#pragma unroll
  for (int j = 0; j < NB; j++)
    if (okb(i, j)) {
      float* p = y + blk(i, j) * 16;
#pragma unroll
      for (int k = 0; k < 16; k += 4) {
        const float4 v = ldcg4(p + k);
        x[j][k] = rb(v.x), x[j][k + 1] = rb(v.y), x[j][k + 2] = rb(v.z), x[j][k + 3] = rb(v.w);
        stcg4(p + k, make_float4(0.0f, 0.0f, 0.0f, 0.0f));
      }
    }
}
// x <- bf16(rmsnorm(x) * w)
DI void norm(float (&x)[NB][16], int i, const float* w, float eps, float* red) {
  float ss = 0.0f;
#pragma unroll
  for (int j = 0; j < NB; j++)
    if (okb(i, j))
#pragma unroll
      for (int k = 0; k < 16; k++) ss += x[j][k] * x[j][k];
  const float r = rsqrtf(bred(ss, red, false) * (1.0f / H) + eps);
#pragma unroll
  for (int j = 0; j < NB; j++)
    if (okb(i, j))
#pragma unroll
      for (int k = 0; k < 16; k++) x[j][k] = rb(x[j][k] * r * __ldg(w + blk(i, j) * 16 + k));
}
DI void ldrow(const bf16* p, int i, float (&x)[NB][16]) {
#pragma unroll
  for (int j = 0; j < NB; j++)
    if (okb(i, j)) {
      const V8 a = ld8(p + blk(i, j) * 16), b = ld8(p + blk(i, j) * 16 + 8);
#pragma unroll
      for (int k = 0; k < 8; k++) x[j][k] = f(a.v[k]), x[j][8 + k] = f(b.v[k]);
    }
}
DI void strow(bf16* p, int i, const float (&x)[NB][16]) {
#pragma unroll
  for (int j = 0; j < NB; j++)
    if (okb(i, j)) {
      V8 a, b;
#pragma unroll
      for (int k = 0; k < 8; k++) a.v[k] = __float2bfloat16(x[j][k]), b.v[k] = __float2bfloat16(x[j][8 + k]);
      st8(p + blk(i, j) * 16, a), st8(p + blk(i, j) * 16 + 8, b);
    }
}
DI void token_steps(const Args& a, Sm& sm, int t) {
  const int i = threadIdx.x - 256;
  float x[NB][16];
#pragma unroll 1
  for (int s = 0; s < a.nops; s++) {
    const int ty = a.ops[s][0];
    const Lay& L = a.lays[a.ops[s][1]];
    if (i == 0 && s) stamp(a, 4 * s);
    if (ty == QO) {  // sigmoid(gate) x attention -> o_proj's operand
      float z[1][16];
      const V8 u = ld8(a.attn + t * QD + i * 16), v = ld8(a.attn + t * QD + i * 16 + 8);
#pragma unroll
      for (int k = 0; k < 16; k++) {
        const float g = rb(__ldcg(a.gate + t * QD + i * 16 + k)), at = f(k < 8 ? u.v[k] : v.v[k - 8]);
        z[0][k] = rb(rb(1.0f / (1.0f + __expf(-g))) * at);
      }
      pieces<1>(z, i, t, QD / 16, a.bo, a.pinv, sm.red);
      fence_pa();
      bar_sync(2, 256);
      if (i == 0) signal(a.cnt + C_QO, 1);
    } else if (ty == N0 || ty == N1 || ty == N2) {
      if (ty == N0) ldrow(a.emb + t * H, i, x), strow(a.h + t * H, i, x);
      else {
        if (i == 0 && has(a, ty == N1 ? GO : GD)) wait_ge(a.cnt + (ty == N1 ? C_GO : C_GD), ty == N1 ? U_GO : U_GD);
        bar_sync(2, 256);
        take(ty == N1 ? a.yo + t * H : a.yd + t * H, i, x);
        norm(x, i, ty == N1 ? L.npa : L.npo, a.eps, sm.red);
        float h[NB][16];
        ldrow(a.h + t * H, i, h);
#pragma unroll
        for (int j = 0; j < NB; j++)
#pragma unroll
          for (int k = 0; k < 16; k++) x[j][k] = rb(x[j][k] + h[j][k]);
        strow(a.h + t * H, i, x);
        if (ty == N2 && L.aux) strow(L.aux + t * H, i, x);
      }
      if (ty == N1) {  // pre-feedforward norm -> gate_up's operand
        norm(x, i, L.npf, a.eps, sm.red);
#pragma unroll
        for (int j = 0; j < NB; j++)
          if (okb(i, j)) nv16(x[j], L.gu_gs, a.bgu + (blk(i, j) >> 4) * B16, t, blk(i, j) & 15);
        fence_pa();
        bar_sync(2, 256);
        if (i == 0) signal(a.cnt + C_N1, 1);
      } else if (ty == N2 && a.ops[s][2]) {
        norm(x, i, a.fnorm, a.eps, sm.red);
        strow(a.out + t * H, i, x);
      } else {  // the next layer's input norm -> qkvg's operand
        norm(x, i, ty == N0 ? L.nin : a.lays[a.ops[s][1] + 1].nin, a.eps, sm.red);
        pieces<NB>(x, i, t, H / 16, a.bq, a.pinv + 64, sm.red);
        fence_pa();
        bar_sync(2, 256);
        if (i == 0) signal(a.cnt + C_N2, 1);
      }
    }
  }
}

// ------------------------------------------------------------------------------------------------ the CTA that completes a tile's sums
DI void fin_gu(const Args& a, const Lay& L, int tile, int et) {  // silu(gate) x up -> down's operand; threads: token et / 4, block et % 4
  const int t = et >> 2, b = et & 3;
  if (t < a.T) {
    float* pg = a.yg + (size_t)t * 2 * FF + tile * 128 + b * 16;
    float x[16];
#pragma unroll
    for (int k = 0; k < 16; k += 4) {
      const float4 g = ldcg4(pg + k), u = ldcg4(pg + 64 + k);
      const float gv[4] = {g.x, g.y, g.z, g.w}, uv[4] = {u.x, u.y, u.z, u.w};
#pragma unroll
      for (int e = 0; e < 4; e++) {
        const float gg = rb(gv[e]);
        x[k + e] = gg / (1.0f + __expf(-gg)) * rb(uv[e]);
      }
      stcg4(pg + k, make_float4(0.0f, 0.0f, 0.0f, 0.0f)), stcg4(pg + 64 + k, make_float4(0.0f, 0.0f, 0.0f, 0.0f));
    }
    nv16(x, L.d_gs, a.bd + (tile >> 2) * B16, t, (tile & 3) * 4 + b);
    fence_pa();
  }
  bar_sync(1, 128);
  if (et == 0) signal(a.cnt + C_D + (tile >> 2), 1);
}
DI void fin_gq(const Args& a, const Lay& L, int tile, int w, int lane) {  // a head of q, k, v or the gate; warp w: tokens w, w + 4, ...
#pragma unroll 1
  for (int t = w; t < a.T; t += 4) {
    float* py = a.yq + (size_t)t * QKVG + tile * 128;
    float x[4];
#pragma unroll
    for (int e = 0; e < 4; e++) x[e] = rb(__ldcg(py + lane + 32 * e)), __stcg(py + lane + 32 * e, 0.0f);
    if (tile < NH + NKV) {
      const float* nw = tile < NH ? a.qn : a.kn;
      const float r = rsqrtf(warp_sum(x[0] * x[0] + x[1] * x[1] + x[2] * x[2] + x[3] * x[3]) * (1.0f / HD) + a.eps);
#pragma unroll
      for (int e = 0; e < 4; e++) x[e] *= r * __ldg(nw + lane + 32 * e);
      if (L.rope) {
        const float* cs = a.cs + a.pos[t] * HD;
#pragma unroll
        for (int e = 0; e < 2; e++) {
          const float co = __ldg(cs + lane + 32 * e), si = __ldg(cs + 64 + lane + 32 * e), u = x[e], v = x[e + 2];
          x[e] = u * co - v * si, x[e + 2] = v * co + u * si;
        }
      }
    }
    if (tile < NH) {
#pragma unroll
      for (int e = 0; e < 4; e++) a.q[t * QD + tile * 128 + lane + 32 * e] = __float2bfloat16(x[e]);
    } else if (tile < NH + 2 * NKV) {
      const int64_t sl = a.slot[t];
      if (sl >= 0) {
        bf16* d = (tile < NH + NKV ? L.kc : L.vc) + (sl / a.kv_bs) * a.kv_sb + (sl % a.kv_bs) * a.kv_sp + ((tile - NH) % NKV) * a.kv_sh;
#pragma unroll
        for (int e = 0; e < 4; e++) d[lane + 32 * e] = __float2bfloat16(x[e]);
      }
    } else {
#pragma unroll
      for (int e = 0; e < 4; e++) a.gate[t * QD + (tile - NH - 2 * NKV) * 128 + lane + 32 * e] = x[e];
    }
  }
}

__global__ void __launch_bounds__(512, 1) glk(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t ring[];
  __shared__ Sm sm;
  const int th = threadIdx.x, lane = th & 31, c = blockIdx.x, nc = gridDim.x;
  const int warp = uni(th >> 5);
  if (th == 0) {
    for (int i = 0; i < NS; i++) mbar_init(&sm.full[i], 2), mbar_init(&sm.empty[i], 1);
    for (int i = 0; i < 2; i++) mbar_init(&sm.af[i], 1), mbar_init(&sm.ae[i], 128);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
  }
  if (warp == 2) tc_alloc(&sm.tmem, 256);
  tc_before();
  __syncthreads();
  tc_after();
  const uint32_t tm = sm.tmem;
  if (th == 0) stamp(a, 0);

  if (warp == 0) {  // ---- weight stream
    const int issue = lane == 0;
    const uint64_t once = evict_first();
    Ring r;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lays[a.ops[s][1]], c, nc);
#pragma unroll 1
      for (int u = g.u0; u < g.u1; u++, r.next()) {
        if (r.n >= NS) mbar_wait(&sm.empty[r.i], r.ph ^ 1);
        mbar_expect_if(sa(&sm.full[r.i]), SA, issue);
        bulk_load_if(sa(ring + r.i * STAGE), (uint64_t)(g.w + (size_t)u * SA), SA, sa(&sm.full[r.i]), once, issue);
      }
    }
  } else if (warp == 1) {  // ---- operand stream
    const int issue = lane == 0;
    const uint64_t keep = evict_normal();
    Ring r;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Gm g = gemm(a, ty, a.lays[a.ops[s][1]], c, nc);
      const int pt = ty == GO ? QO : ty == GU ? N1 : ty == GD ? GU : has(a, N0) ? N0 : N2;
      const bool dep = has(a, pt);
      if (ty != GD && g.u0 < g.u1 && dep) {
        if (lane == 0) wait_ge(a.cnt + (ty == GO ? C_QO : ty == GU ? C_N1 : C_N2), a.T);
        __syncwarp();
      }
      if (lane == 0 && ty != GD) stamp(a, 1 + 4 * s);
      if (GLK_RF == 1 && ty != GD && lane == 0) fence_rd();
      int ready = -1;
#pragma unroll 1
      for (int u = g.u0; u < g.u1; u++, r.next()) {
        const int k = u % g.KS;
        if (ty == GD && k != ready && dep) {
          if (lane == 0) wait_ge(a.cnt + C_D + k, 4);
          __syncwarp();
          if (lane == 0 && ready < 0) stamp(a, 1 + 4 * s);
          if (GLK_RF == 1 && lane == 0) fence_rd();
          ready = k;
        }
        if (r.n >= NS) mbar_wait(&sm.empty[r.i], r.ph ^ 1);
        if (GLK_RF == 2 && issue) fence_rd();
        mbar_expect_if(sa(&sm.full[r.i]), g.bsz, issue);
        bulk_load_if(sa(ring + r.i * STAGE + SA), (uint64_t)(g.b + (size_t)k * g.bsz), g.bsz, sa(&sm.full[r.i]), keep, issue);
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
      const Gm g = gemm(a, ty, a.lays[a.ops[s][1]], c, nc);
      const uint32_t idesc = (1u << 7) | (1u << 10) | ((uint32_t)(g.N >> 3) << 17) | (8u << 24), boff = g.N / 8 * 1024;
#pragma unroll 1
      for (int u = g.u0; u < g.u1; seg++) {
        const int end = min(g.u1, (u / g.KS + 1) * g.KS), j = seg & 1;
        if (seg >= 2) mbar_wait(&sm.ae[j], ((seg >> 1) - 1) & 1), tc_after();
        const uint32_t acc = tm + j * 64;
#pragma unroll 1
        for (const int first = u; u < end; u++, r.next()) {
          mbar_wait(&sm.full[r.i], r.ph);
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
      if (lane == 0) stamp(a, 2 + 4 * s);
    }
  } else if (warp >= 4 && warp < 8) {  // ---- epilogue
    const int qd = warp & 3, row = qd * 32 + lane, et = th - 128;
    int seg = 0;
#pragma unroll 1
    for (int s = 0; s < a.nops; s++) {
      const int ty = a.ops[s][0];
      if (!is_gemm(ty)) continue;
      const Lay& L = a.lays[a.ops[s][1]];
      const Gm g = gemm(a, ty, L, c, nc);
#pragma unroll 1
      for (int u = g.u0; u < g.u1; seg++) {
        const int tile = u / g.KS, end = min(g.u1, (tile + 1) * g.KS), n = end - u, j = seg & 1;
        const bool first = u == g.u0;
        u = end;
        const float ws = __ldg(g.ws + tile * 128 + row);
        mbar_wait(&sm.af[j], (seg >> 1) & 1);
        tc_after();
        if (et == 0) stamp2(a, seg, 0);
        float v[TM];
        const uint32_t ta = tm + ((uint32_t)(qd * 32) << 16) + j * 64;
        if (g.N == 64) {
          if (first) {
            if (et < 64) sm.pi[et] = __ldcg(a.pinv + (ty == GO ? 0 : 64) + et);
            bar_sync(1, 128);
          }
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
        if (et == 0) stamp2(a, seg, 1);
        float* y = g.y + tile * 128 + row;
#pragma unroll
        for (int t = 0; t < TM; t++)
          if (t < a.T) asm volatile("red.relaxed.gpu.global.add.f32 [%0], %1;" ::"l"(y + (size_t)t * g.M), "f"(v[t] * ws) : "memory");
        if (et == 0) stamp2(a, seg, 2);
        if (ty == GU || ty == GQ) {
          bar_sync(1, 128);
          if (et == 0) {
            sm.last = atom_add(a.cnt + (ty == GU ? C_G : C_Q) + tile, n) + n == (uint32_t)g.KS;
          }
          bar_sync(1, 128);
          if (et == 0) stamp2(a, seg, 3);
          if (sm.last) {
            if (ty == GU) fin_gu(a, L, tile, et);
            else fin_gq(a, L, tile, warp - 4, lane);
          }
          if (et == 0) stamp2(a, seg, 4 + sm.last);
        }
      }
      if ((ty == GO || ty == GD) && g.u0 < g.u1) {
        bar_sync(1, 128);
        if (et == 0) signal(a.cnt + (ty == GO ? C_GO : C_GD), g.u1 - g.u0);
      }
      if (et == 0) stamp(a, 3 + 4 * s);
    }
  } else if (warp >= 8 && c < a.T) {
    token_steps(a, sm, c);
    if (th == 256) stamp(a, 4 * a.nops);
  }
  tc_before();
  __syncthreads();
  tc_after();
  if (warp == 2) tc_free(tm, 256);
  if (th == 0) {
    __threadfence();
    if (atomicAdd(a.cnt + C_DONE, 1u) == (uint32_t)nc - 1) {
      for (int i = 0; i < NCNT; i++) a.cnt[i] = 0;
      __threadfence();
    }
  }
}
}  // namespace

extern "C" int glk_sizes(int* o) {
  o[0] = sizeof(Args), o[1] = sizeof(Lay), o[2] = NCNT, o[3] = NS * STAGE, o[4] = B16, o[5] = B64;
  return 0;
}
extern "C" int glk_run(const void* args, int nc, void* stream) {
  constexpr int smem = NS * STAGE;
  static const cudaError_t set = cudaFuncSetAttribute(glk, cudaFuncAttributeMaxDynamicSharedMemorySize, smem);
  if (set) return (int)set;
  glk<<<nc, 512, smem, (cudaStream_t)stream>>>(*reinterpret_cast<const Args*>(args));
  return (int)cudaGetLastError();
}
