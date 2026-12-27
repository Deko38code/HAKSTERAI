// Our decode megakernel, stage B: one persistent launch runs the MLP blocks of every layer with their real
// dependencies (RMSNorm -> gate/up -> SiLU(gate) * up -> down -> residual), for up to 8 token rows.
//
// Runs on any GPU from sm_80: mma.sync on bf16 weights read straight from memory in fragment order (stage A), and
// plain counters in global memory in place of hardware barriers.
//
// Per layer, every warp of every block walks the same four phases:
//   E  the residual update and the RMSNorm, which writes the B operand of gate/up   (the first 160 warps)
//   A  gate and up together: an item is a 16-row tile of both over the whole K; it applies the activation and writes
//      the B operand of down
//   D  down: an item is (16-row tile, K segment); partial sums go to a slot per segment, so the residual update adds
//      them in a fixed order and the result does not depend on which warp ran when
//
// Layouts (H hidden, I intermediate, T = 8 token rows):
//   weights      fragment order, [tile][chunk][lane] x 16 bytes (see mk_gemv.cu)
//   X            float  [H][T]      the residual stream
//   Bx           uint2  [H/16][32]  gate/up's B operand, in fragment order
//   Ht           bf16   [T][I]      down's B operand (token-major: a lane's two operand words are two 4-byte reads)
//   P            float  [S][H][T]   down's partial sums, one slot per K segment
//   ssq          float  [H/16][T]   per-chunk sums of squares for the RMSNorm
//   cnt          int    [L + 1][4]  phase counters: E1, E2, A, D

#define T 8
struct LayerPtrs {
  const uint4* wg;      // gate_proj  [I/16][H/16][32]
  const uint4* wu;      // up_proj    [I/16][H/16][32]
  const uint4* wd;      // down_proj  [H/16][I/16][32]
  const float* norm;    // RMSNorm weight [H]
};

__device__ __forceinline__ void mma_bf16(float (&d)[4], const uint4& a, unsigned b0, unsigned b1) {
  asm volatile(
      "mma.sync.aligned.m16n8k16.row.col.f32.bf16.bf16.f32 "
      "{%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};\n"
      : "+f"(d[0]), "+f"(d[1]), "+f"(d[2]), "+f"(d[3])
      : "r"(a.x), "r"(a.y), "r"(a.z), "r"(a.w), "r"(b0), "r"(b1));
}
__device__ __forceinline__ unsigned to_bf16(float f) {
  unsigned u = __float_as_uint(f);
  u += 0x7fffu + ((u >> 16) & 1u);  // round to nearest even
  return u >> 16;
}
__device__ __forceinline__ void wait_for(const int* counter, int target) {
  while (*(volatile const int*)counter < target) {}
}

extern "C" __global__ void mk_mlp_chain(const LayerPtrs* layers, int L, int H, int I, int S, int warps,
                                        float* X, uint2* Bx, unsigned short* Ht, float* P, float* ssq, int* cnt,
                                        float eps) {
  const int lane = threadIdx.x & 31, g = lane >> 2, t = lane & 3;
  const int gw = blockIdx.x * warps + (threadIdx.x >> 5);
  const int total = gridDim.x * warps;
  const int HC = H / 16, IT = I / 16, IC = I / 16, HT = H / 16;
  const int seg = (IC + S - 1) / S;  // chunks per K segment of down

  for (int l = 0; l <= L; ++l) {
    int* c = cnt + 4 * l;
    // ---------------------------------------------------------------- E: residual update, RMSNorm, gate/up's B
    if (gw < HC) {
      const int k0 = 16 * gw;
      const int ks[4] = {2 * t, 2 * t + 1, 2 * t + 8, 2 * t + 9};
      float x[4];
      float sq = 0.f;
#pragma unroll
      for (int q = 0; q < 4; ++q) {
        float* px = X + (size_t)(k0 + ks[q]) * T + g;
        float v = *px;
        if (l > 0) {
          const float* pp = P + (size_t)(k0 + ks[q]) * T + g;
          for (int s = 0; s < S; ++s) v += pp[(size_t)s * H * T];  // fixed order: the same sum whoever ran first
          *px = v;
        }
        x[q] = v;
        sq += v * v;
      }
      if (l == L) {
        if (lane == 0) atomicAdd(c + 0, 1);
        continue;
      }
      // this token's sum of squares over the chunk: the four lanes of the token
      sq += __shfl_xor_sync(0xffffffffu, sq, 1);
      sq += __shfl_xor_sync(0xffffffffu, sq, 2);
      if (t == 0) ssq[gw * T + g] = sq;
      __syncwarp();
      if (lane == 0) atomicAdd(c + 0, 1);
      wait_for(c + 0, HC);
      float tot = 0.f;
      for (int cc = 0; cc < HC; ++cc) tot += ssq[cc * T + g];  // fixed order
      const float scale = rsqrtf(tot / (float)H + eps);
      const float* nw = layers[l].norm + k0;
      unsigned h[4];
#pragma unroll
      for (int q = 0; q < 4; ++q) h[q] = to_bf16(x[q] * scale * nw[ks[q]]);
      Bx[gw * 32 + lane] = make_uint2(h[0] | (h[1] << 16), h[2] | (h[3] << 16));
      __syncwarp();
      if (lane == 0) atomicAdd(c + 1, 1);
    } else if (l == L) {
      continue;
    }
    wait_for(c + 1, HC);

    // ---------------------------------------------------------------- A: gate and up, the activation, down's B
    const LayerPtrs lp = layers[l];
    for (int it = gw; it < IT; it += total) {
      const uint4* ag = lp.wg + (size_t)it * HC * 32 + lane;
      const uint4* au = lp.wu + (size_t)it * HC * 32 + lane;
      const uint2* b = Bx + lane;
      float dg[4] = {0.f, 0.f, 0.f, 0.f}, du[4] = {0.f, 0.f, 0.f, 0.f};
      for (int cc = 0; cc < HC; cc += 4) {
        uint4 vg[4], vu[4];
        uint2 vb[4];
#pragma unroll
        for (int u = 0; u < 4; ++u) vg[u] = ag[(cc + u) * 32];
#pragma unroll
        for (int u = 0; u < 4; ++u) vu[u] = au[(cc + u) * 32];
#pragma unroll
        for (int u = 0; u < 4; ++u) vb[u] = b[(cc + u) * 32];
#pragma unroll
        for (int u = 0; u < 4; ++u) {
          mma_bf16(dg, vg[u], vb[u].x, vb[u].y);
          mma_bf16(du, vu[u], vb[u].x, vb[u].y);
        }
      }
      // D fragment: rows g and g + 8, token columns 2t and 2t + 1
      const int rows[4] = {g, g, g + 8, g + 8}, toks[4] = {2 * t, 2 * t + 1, 2 * t, 2 * t + 1};
#pragma unroll
      for (int q = 0; q < 4; ++q) {
        const float a = dg[q] / (1.f + __expf(-dg[q])) * du[q];
        Ht[(size_t)toks[q] * I + it * 16 + rows[q]] = (unsigned short)to_bf16(a);
      }
      __syncwarp();
      if (lane == 0) atomicAdd(c + 2, 1);
    }
    wait_for(c + 2, IT);

    // ---------------------------------------------------------------- D: down, into its segment's slot
    for (int it = gw; it < HT * S; it += total) {
      const int tile = it / S, s = it % S;
      const int c0 = s * seg, c1 = min(IC, c0 + seg);
      const uint4* a = lp.wd + ((size_t)tile * IC + c0) * 32 + lane;
      const unsigned short* hb = Ht + (size_t)g * I + c0 * 16 + 2 * t;
      float d[4] = {0.f, 0.f, 0.f, 0.f};
      int cc = 0;
      for (; cc + 4 <= c1 - c0; cc += 4) {
        uint4 va[4];
        unsigned b0[4], b1[4];
#pragma unroll
        for (int u = 0; u < 4; ++u) va[u] = a[(cc + u) * 32];
#pragma unroll
        for (int u = 0; u < 4; ++u) {
          b0[u] = *(const unsigned*)(hb + (cc + u) * 16);
          b1[u] = *(const unsigned*)(hb + (cc + u) * 16 + 8);
        }
#pragma unroll
        for (int u = 0; u < 4; ++u) mma_bf16(d, va[u], b0[u], b1[u]);
      }
      for (; cc < c1 - c0; ++cc)
        mma_bf16(d, a[cc * 32], *(const unsigned*)(hb + cc * 16), *(const unsigned*)(hb + cc * 16 + 8));
      const int rows[4] = {g, g, g + 8, g + 8}, toks[4] = {2 * t, 2 * t + 1, 2 * t, 2 * t + 1};
      float* p = P + (size_t)s * H * T + (size_t)(tile * 16) * T;
#pragma unroll
      for (int q = 0; q < 4; ++q) p[rows[q] * T + toks[q]] = d[q];
      __syncwarp();
      if (lane == 0) atomicAdd(c + 3, 1);
    }
    wait_for(c + 3, HT * S);
  }
}
