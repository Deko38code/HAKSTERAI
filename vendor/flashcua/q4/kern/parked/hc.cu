// The gated-residual boundary of up to 8 tokens in one launch (128 CTAs, one per SM): combine the block output into the 4 streams,
// RMSNorm, low-rank down projection + SiLU, up projection, sigmoid gate, mean over the streams.
//   phase A: CTA (m, g) holds 128 of the 256 down rows and K group g (128 of 8192 values): its partial sums go to shared sums in L2
//   phase B: CTA 2j + 1 holds the up rows of 32 features of all 4 streams: y[:, 32j .. 32j + 31]
// Weights are repacked (pack_* in q4k.py) so that each CTA's block is one contiguous copy, issued before the previous kernel has finished.
#include "dev.cuh"
using namespace q4;

namespace {
constexpr int H = 2048, HC = 4, R = 256, TMAX = 8, NCTA = 128, KA = 128, NGRP = HC * H / KA, GPS = H / KA;
constexpr int ROW_INJ = 256, ROW_RMS = 260, NROW = 264, NWORD = HC * TMAX * NROW;
struct Args {
  const bf16 *h, *out, *shared, *sgate, *inj;  // [T][8192], [T][2048], the same or null, [T][1] or null, [T][4] or null
  const bf16 *w_norm, *w_down, *w_inj, *w_up;  // [8192], packed, [4][8192] (null: no injection rows), packed
  bf16 *h_out, *y, *inj_out;                   // [T][8192] or null, [T][2048], [T][4] or null
  unsigned long long* acc;                     // [2 copies][HC streams][TMAX][NROW], zeroed: a stream's K groups add to its own sums (few
                                               // writers per word), a warp's rows share cache lines
  uint32_t* count;                             // CTAs that have finished, over all launches
  float eps;
};
struct Smem {
  alignas(1024) uint8_t wa[KA * 128 * 2];      // 32 KB
  alignas(1024) uint8_t wb[R * 128 * 2];       // 64 KB
  alignas(1024) uint8_t xa[KA / 8 * 128];
  alignas(1024) uint8_t xb[R / 8 * 128];
  alignas(16) float hb[TMAX][KA];              // this CTA's K group of the combined state
  float red[TMAX][8], rrms[HC][TMAX], mix[HC][TMAX][32];
  alignas(8) uint64_t ba, bb, ca, cb;          // weights landed, MMAs done
  uint32_t tmem;
};

template <int T>
__global__ void __launch_bounds__(256, 1) hc_small(const __grid_constant__ Args a) {
  extern __shared__ __align__(1024) uint8_t raw[];
  Smem& sm = *reinterpret_cast<Smem*>(raw);
  const int th = threadIdx.x, warp = th >> 5, lane = th & 31;
  const int cta = blockIdx.x, m = cta & 1, g = cta >> 1, s = g / GPS, gs = g % GPS, j = cta >> 1;
  const bool phase_b = m == 1, do_inj = a.w_inj && m == 0;

  // ---- before the previous kernel has finished: the weights
  STAMP(th == 0, 0);
  if (th == 0) {
    mbar_init(&sm.ba, 1); mbar_init(&sm.bb, 1); mbar_init(&sm.ca, 1); mbar_init(&sm.cb, 1);
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
    mbar_expect(&sm.ba, sizeof(sm.wa));
    bulk_load(sm.wa, a.w_down + (size_t)cta * KA * 128, sizeof(sm.wa), &sm.ba, evict_normal());
    if (phase_b) {
      mbar_expect(&sm.bb, sizeof(sm.wb));
      bulk_load(sm.wb, a.w_up + (size_t)j * R * 128, sizeof(sm.wb), &sm.bb, evict_normal());
    }
  }
  if (warp == 1) for (int i = lane; i < (int)sizeof(sm.xa) / 16; i += 32) reinterpret_cast<uint4*>(sm.xa)[i] = make_uint4(0, 0, 0, 0);
  if (warp == 2) for (int i = lane; i < (int)sizeof(sm.xb) / 16; i += 32) reinterpret_cast<uint4*>(sm.xb)[i] = make_uint4(0, 0, 0, 0);
  const int kk = (th & 15) * 8, c = j * 32 + lane;
  V8 wv, wi[HC];
  float wn = 0.0f;
  if (th < 16) {
    wv = ld8(a.w_norm + g * KA + kk);
    if (do_inj)
#pragma unroll
      for (int q = 0; q < HC; q++) wi[q] = ld8(a.w_inj + (size_t)q * HC * H + g * KA + kk);
  }
  if (phase_b && warp < HC) wn = f(a.w_norm[warp * H + c]);
  __syncthreads();
  cudaGridDependencySynchronize();
  STAMP(th == 0, 1);
  if (warp == 0) tc_alloc(&sm.tmem, 32);
  const uint32_t ep = (ld_relaxed(a.count) / NCTA) & 1;
  unsigned long long *acc = a.acc + ep * NWORD, *mine_acc = acc + s * TMAX * NROW;

  // ---- every input of the launch, all loads in flight together
  const int k0 = th * 8;
  const bool mine = k0 / KA == gs;  // 16 threads
  V8 rv[T], bv[T], sv[T];
  bf16 iv_[T], sg_[T], xr[T], xb_[T], xs_[T], xi[T];
#pragma unroll
  for (int t = 0; t < T; t++) {
    rv[t] = ld8(a.h + (size_t)t * HC * H + s * H + k0), bv[t] = ld8(a.out + (size_t)t * H + k0);
    if (a.shared) sv[t] = ld8(a.shared + (size_t)t * H + k0), sg_[t] = a.sgate[t];
    if (a.inj) iv_[t] = a.inj[t * HC + s];
  }
  if (phase_b && warp < HC)
#pragma unroll
    for (int t = 0; t < T; t++) {
      xr[t] = a.h[(size_t)t * HC * H + warp * H + c], xb_[t] = a.out[(size_t)t * H + c];
      if (a.shared) xs_[t] = a.shared[(size_t)t * H + c];
      if (a.inj) xi[t] = a.inj[t * HC + warp];
    }
  if (warp == 7)  // the other copy of the sums, clean for the next launch
    for (int r = cta * 32 + lane; r < NWORD; r += NCTA * 32) a.acc[(ep ^ 1) * NWORD + r] = 0ull;

  // ---- phase A: this stream's combined state (every CTA of the stream: its norm), then the K group's B operand
#pragma unroll
  for (int t = 0; t < T; t++) {
    float o[8], ss = 0.0f;
    const float iv = a.inj ? 2.0f * sigm(f(iv_[t]) * 0.25f) : 1.0f, sg = a.shared ? sigm(f(sg_[t])) : 0.0f;
#pragma unroll
    for (int i = 0; i < 8; i++) {
      float b = f(bv[t].v[i]);
      if (a.shared) b += sg * f(sv[t].v[i]);
      o[i] = rb(f(rv[t].v[i]) + b * iv);
      ss += o[i] * o[i];
    }
    ss = warp_sum(ss);
    if (lane == 0) sm.red[t][warp] = ss;
    if (mine) {
      V8 w;
#pragma unroll
      for (int i = 0; i < 8; i++) sm.hb[t][k0 % KA + i] = o[i], w.v[i] = __float2bfloat16(o[i]);
      if (a.h_out && ((k0 % KA) / 64) == m) st8(a.h_out + (size_t)t * HC * H + s * H + k0, w);
    }
  }
  __syncthreads();
  STAMP(th == 0, 2);
  if (th < 16) {  // B operand of the K group
    float inj[HC][T];
#pragma unroll
    for (int t = 0; t < T; t++) {
      float ss = 0.0f;
#pragma unroll
      for (int q = 0; q < 8; q++) ss += sm.red[t][q];
      const float rr = rsqrtf(ss / H + a.eps);
      V8 x;
#pragma unroll
      for (int i = 0; i < 8; i++) {
        float v = sm.hb[t][kk + i] * rr;
        v += v * f(wv.v[i]);
        x.v[i] = __float2bfloat16(v);
      }
      st8(reinterpret_cast<bf16*>(sm.xa + th * 128 + t * 16), x);
      if (do_inj)
#pragma unroll
        for (int q = 0; q < HC; q++) {
          float v = 0.0f;
#pragma unroll
          for (int i = 0; i < 8; i++) v += f(x.v[i]) * f(wi[q].v[i]);
          inj[q][t] = v;
        }
      if (th == 0 && m == 0 && gs == 0) acc_add(mine_acc + t * NROW + ROW_RMS, rr);
    }
    if (do_inj)
#pragma unroll
      for (int t = 0; t < T; t++)
#pragma unroll
        for (int q = 0; q < HC; q++) {
          float v = inj[q][t];
#pragma unroll
          for (int o = 8; o; o >>= 1) v += __shfl_xor_sync(0xffffu, v, o);
          if (th == 0) acc_add(mine_acc + t * NROW + ROW_INJ + q, v);
        }
  }
  fence_async();
  tc_before();
  __syncthreads();
  tc_after();
  const uint32_t tm = sm.tmem;
  STAMP(th == 0, 3);
  auto gemm = [&](const uint8_t* w, const uint8_t* x, int steps, uint64_t* full, uint64_t* done) {
    if (warp == 7) {
      mbar_wait(full, 0);
      __syncwarp();
      if (elect()) {
#pragma unroll 8
        for (int q = 0; q < steps; q++) {
          // Both BF16 operands come from shared memory. elect() chose the issuing lane.
          tc_mma<KBF, false>(tm, 0, desc_a(sa(w) + q * A_STEP), desc_b(sa(x) + q * B_STEP), 0, 0, q > 0, 1);
        }
        tc_commit(done);
      }
    }
  };
  gemm(sm.wa, sm.xa, KA / 16, &sm.ba, &sm.ca);
  if (warp < 4) {
    mbar_wait(&sm.ca, 0);
    tc_after();
    float v[8];
    tc_ld8(tm + ((warp * 32) << 16), v);
    STAMP(th == 0, 4);
#pragma unroll
    for (int t = 0; t < T; t++) acc_add(mine_acc + t * NROW + m * 128 + th, v[t]);
  }
  if (phase_b) {
    // ---- phase B: the low-rank rows, complete once all 64 K groups have been added
    auto total = [&](int row, float (&o)[T]) {  // a row's sums over the streams
      unsigned long long w[HC][T];
      bool ok;
      do {
#pragma unroll
        for (int q = 0; q < HC; q++)
#pragma unroll
          for (int t = 0; t < T; t++) asm volatile("ld.relaxed.gpu.global.b64 %0, [%1];" : "=l"(w[q][t]) : "l"(acc + (q * TMAX + t) * NROW + row) : "memory");
        ok = true;
#pragma unroll
        for (int q = 0; q < HC; q++)
#pragma unroll
          for (int t = 0; t < T; t++) ok &= ((uint32_t)w[q][t] & 255u) == GPS;
      } while (!ok);
#pragma unroll
      for (int t = 0; t < T; t++)
        o[t] = (float)(((long long)w[0][t] >> 8) + ((long long)w[1][t] >> 8) + ((long long)w[2][t] >> 8) + ((long long)w[3][t] >> 8)) * (1.0f / 268435456.0f);
    };
    float lo[T];
    total(th, lo);
#pragma unroll
    for (int t = 0; t < T; t++) {
      const float v = lo[t] * (1.0f / HC);
      reinterpret_cast<bf16*>(sm.xb + (th >> 3) * 128 + t * 16)[th & 7] = __float2bfloat16(v * sigm(v));
    }
    if (th < HC) {
      float rr[T];
      acc_wait_n<T>(acc + th * TMAX * NROW + ROW_RMS, NROW, 1, rr);
#pragma unroll
      for (int t = 0; t < T; t++) sm.rrms[th][t] = rr[t];
    }
    fence_async();
    tc_before();
    __syncthreads();
    tc_after();
    cudaTriggerProgrammaticLaunchCompletion();
    STAMP(th == 0, 5);
    gemm(sm.wb, sm.xb, R / 16, &sm.bb, &sm.cb);
    if (warp < HC) {
      float xs[T];
#pragma unroll
      for (int t = 0; t < T; t++) {
        float b = f(xb_[t]);
        if (a.shared) b += sigm(f(sg_[t])) * f(xs_[t]);
        const float iv = a.inj ? 2.0f * sigm(f(xi[t]) * 0.25f) : 1.0f;
        const float x = rb(f(xr[t]) + b * iv) * sm.rrms[warp][t];
        xs[t] = rb(x + x * wn);
      }
      mbar_wait(&sm.cb, 0);
      tc_after();
      float v[8];
      tc_ld8(tm + ((warp * 32) << 16), v);
      STAMP(th == 0, 6);
#pragma unroll
      for (int t = 0; t < T; t++) sm.mix[warp][t][lane] = sigm(v[t]) * xs[t];
    } else if (a.inj_out && j == 0 && warp == 4 && lane < HC) {
      float v[T];
      total(ROW_INJ + lane, v);
#pragma unroll
      for (int t = 0; t < T; t++) a.inj_out[t * HC + lane] = __float2bfloat16(v[t]);
    }
    tc_before();
    __syncthreads();
    tc_after();
    if (warp < T) {
      const float v = sm.mix[0][warp][lane] + sm.mix[1][warp][lane] + sm.mix[2][warp][lane] + sm.mix[3][warp][lane];
      a.y[(size_t)warp * H + c] = __float2bfloat16(v * 0.25f);
    }
  } else {
    tc_before();
    __syncthreads();
    tc_after();
  }
  STAMP(th == 0, 7);
  if (warp == 0) tc_free(tm, 32);
  if (th == 0) red_inc(a.count);
}

template <int T>
int launch(cudaStream_t stream, const Args& a) {
  static const cudaError_t set = cudaFuncSetAttribute(hc_small<T>, cudaFuncAttributeMaxDynamicSharedMemorySize, sizeof(Smem));
  if (set != cudaSuccess) return (int)set;
  cudaLaunchAttribute at[1];
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization;
  at[0].val.programmaticStreamSerializationAllowed = 1;
  cudaLaunchConfig_t c{};
  c.gridDim = dim3(NCTA); c.blockDim = dim3(256); c.dynamicSmemBytes = sizeof(Smem); c.stream = stream; c.attrs = at; c.numAttrs = 1;
  return (int)cudaLaunchKernelEx(&c, hc_small<T>, a);
}
}  // namespace

extern "C" int q4k_hc_small(void* stream, int T, const void* h, const void* out, const void* shared, const void* sgate, const void* inj, const void* w_norm,
                            const void* w_down, const void* w_inj, const void* w_up, void* h_out, void* y, void* inj_out, void* acc, void* count, float eps) {
  if (T < 1 || T > TMAX) return -1;
  const Args a{(const bf16*)h, (const bf16*)out, (const bf16*)shared, (const bf16*)sgate, (const bf16*)inj, (const bf16*)w_norm, (const bf16*)w_down,
               (const bf16*)w_inj, (const bf16*)w_up, (bf16*)h_out, (bf16*)y, (bf16*)inj_out, (unsigned long long*)acc, (uint32_t*)count, eps};
  static int (*const fn[TMAX])(cudaStream_t, const Args&) = {launch<1>, launch<2>, launch<3>, launch<4>, launch<5>, launch<6>, launch<7>, launch<8>};
  return fn[T - 1]((cudaStream_t)stream, a);
}
