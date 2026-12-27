// The verify step's sliding-window attention for Muse Glimmer: T = 16 query tokens (the last 16 positions), 32 query heads over 2 KV heads,
// head dim 128, bf16 paged KV cache [blocks][KV heads][block size][K 128 | V 128]. A group of NCH CTAs takes HPC query heads of one KV
// head; its CTAs split the keys in use (at most window + T - 1), KC each, KW per warp (a warp: one query head, mma.sync). The warps' partial
// results combine in shared memory, the CTAs' through global memory after the group's CTAs are all done (a counter). The K/V rows from
// before this step load before the kernel before (which writes the step's own rows) is done.
#include <cuda_runtime.h>
#include <cuda_bf16.h>
#include <cstdint>
#define DI __device__ __forceinline__

namespace {
constexpr int T = 16, NH = 32, NKV = 2, HD = 128, KW = 48;
constexpr int HPC = 4, WPH = 3, NW = HPC * WPH, KC = WPH * KW, NCH = (2048 + T - 1 + KC - 1) / KC;  // 4 heads, 3 warps each; 15 chunks
constexpr int NG = NKV * (NH / NKV / HPC), GRID = NG * NCH;                                            // 8 groups, 120 CTAs
constexpr int RS = HD + 8, ROWS = HPC * T;  // fp32 rows' stride (shared memory); a group's rows (head, token)
constexpr int SKV = KC * 256, SMEM = 2 * SKV + NW * T * 8;
static_assert((WPH - 1) * ROWS * RS * 4 <= 2 * SKV && KC * 16 % (NW * 32) == 0 && (ROWS + NCH - 1) / NCH * 64 <= NW * 32, "layout");

struct AArgs {
  const __nv_bfloat16* q;   // [T][NH][HD]
  const __nv_bfloat16* kv;  // the layer's cache
  int64_t sb, sh, sp;       // its strides (elements): block, head, position
  int bs;                   // block size
  const int* bt;            // the request's block table
  const int* seq;           // its length, the T new tokens included
  int wl;                   // key j visible to position p when p - wl <= j <= p
  float scale;              // softmax scale x log2(e)
  __nv_bfloat16* out;       // [T][NH][HD]
  float* part;              // [NG][NCH][ROWS][HD] the CTAs' outputs (unnormalized)
  float2* ml;               // [NG][NCH][ROWS] their (max, sum), log2 units
  int* cnt;                 // [NG][2] zero (and zero again after each launch)
  long long* prof;          // (or null) per CTA, 8 globaltimer stamps
};

DI uint32_t sa(const void* p) { return (uint32_t)__cvta_generic_to_shared(p); }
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
DI int ld_acq(const int* p) {
  int v;
  asm volatile("ld.acquire.gpu.global.b32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI long long gt() {
  long long t;
  asm volatile("mov.u64 %0, %globaltimer;" : "=l"(t));
  return t;
}
#define STAMP(i) \
  if (a.prof && tid == 0) a.prof[blockIdx.x * 8 + (i)] = gt();

__global__ void __launch_bounds__(NW * 32, 1) gla(const __grid_constant__ AArgs a) {
  extern __shared__ __align__(128) uint8_t sm[];
  uint8_t *sk = sm, *sv = sm + SKV;                                 // K / V rows of 16 chunks of 16 B; chunk c of row r at c ^ (r & 7)
  float2* wml = reinterpret_cast<float2*>(sm + 2 * SKV);           // [NW][T] each warp's (max, sum), log2 units
  const int tid = threadIdx.x, lane = tid & 31, w = tid >> 5, rank = blockIdx.x % NCH, grp = blockIdx.x / NCH;
  const int g = grp / (NH / NKV / HPC), h = w % HPC, j = w / HPC, hq = g * (NH / NKV) + grp % (NH / NKV / HPC) * HPC + h;
  float* part = a.part + (size_t)grp * NCH * ROWS * HD;
  float2* pml = a.ml + grp * NCH * ROWS;
  STAMP(0);
  asm volatile("griddepcontrol.launch_dependents;" ::: "memory");
  // (the block table, the length and the rows before this step's: written before the kernel before started)
  const int seq = *a.seq, hi = seq - 1, lo = max(0, seq - T - a.wl), k0 = lo + rank * KC, fresh = seq - T;
  const auto load = [&](bool after) {
#pragma unroll
    for (int it = 0; it < KC * 16 / (NW * 32); it++) {
      const int i = tid + it * NW * 32, r = i >> 4, c = i & 15, key = min(k0 + r, hi);
      if ((key >= fresh) != after) continue;
      const __nv_bfloat16* s = a.kv + (int64_t)__ldg(a.bt + key / a.bs) * a.sb + g * a.sh + (int64_t)(key % a.bs) * a.sp + c * 8;
      const int o = r * 256 + ((c ^ (r & 7)) << 4);
      cp16(sa(sk + o), s), cp16(sa(sv + o), s + HD);
    }
    asm volatile("cp.async.commit_group;" ::: "memory");
  };
  load(false);
  asm volatile("griddepcontrol.wait;" ::: "memory");
  STAMP(1);
  load(true);
  const int gq = lane >> 2, cq = lane & 3, mi = lane >> 3, r8 = lane & 7, kb = j * KW;
  uint32_t qa[8][4];
  {
    const uint32_t* q0 = reinterpret_cast<const uint32_t*>(a.q + ((size_t)gq * NH + hq) * HD);
    const uint32_t* q1 = reinterpret_cast<const uint32_t*>(a.q + ((size_t)(gq + 8) * NH + hq) * HD);
#pragma unroll
    for (int kk = 0; kk < 8; kk++) qa[kk][0] = q0[8 * kk + cq], qa[kk][1] = q1[8 * kk + cq], qa[kk][2] = q0[8 * kk + 4 + cq], qa[kk][3] = q1[8 * kk + 4 + cq];
  }
  asm volatile("cp.async.wait_all;" ::: "memory");
  __syncthreads();
  STAMP(2);
  float m0 = -INFINITY, m1 = -INFINITY, l0 = 0.0f, l1 = 0.0f, o[16][4];
#pragma unroll
  for (int n = 0; n < 16; n++) o[n][0] = o[n][1] = o[n][2] = o[n][3] = 0.0f;
  if (k0 + kb <= hi) {
    // S = Q K^T: KW / 8 tiles of 8 keys
    float s[KW / 8][4];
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
    // the mask; the rows' (tokens gq, gq + 8) max and exponentials
    const int p0 = fresh + gq, p1 = p0 + 8;
#pragma unroll
    for (int jn = 0; jn < KW / 8; jn++)
#pragma unroll
      for (int e = 0; e < 4; e++) {
        const int key = k0 + kb + 8 * jn + 2 * cq + (e & 1), p = e < 2 ? p0 : p1;
        s[jn][e] = key <= p && key >= p - a.wl ? s[jn][e] * a.scale : -INFINITY;
        if (e < 2) m0 = fmaxf(m0, s[jn][e]); else m1 = fmaxf(m1, s[jn][e]);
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
    // O = P V: 16 tiles of 8 dims, KW / 16 steps of 16 keys
#pragma unroll
    for (int kk = 0; kk < KW / 16; kk++) {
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
  STAMP(3);
  // the warps of a head -> the CTA's partial (warp j = 0 sums; the others' through the K / V space)
  if (cq == 0) wml[w * T + gq] = make_float2(m0, l0), wml[w * T + gq + 8] = make_float2(m1, l1);
  __syncthreads();
  float M0 = -INFINITY, M1 = -INFINITY;
#pragma unroll
  for (int jj = 0; jj < WPH; jj++) M0 = fmaxf(M0, wml[(h + HPC * jj) * T + gq].x), M1 = fmaxf(M1, wml[(h + HPC * jj) * T + gq + 8].x);
  const float f0 = m0 == -INFINITY ? 0.0f : exp2f(m0 - M0), f1 = m1 == -INFINITY ? 0.0f : exp2f(m1 - M1);
  const int r0 = h * T + gq, r1 = r0 + 8;
  float* buf = reinterpret_cast<float*>(sm);  // [WPH - 1][ROWS][RS]
  if (j > 0) {
    float* b = buf + (j - 1) * ROWS * RS;
#pragma unroll
    for (int n = 0; n < 16; n++) {
      *reinterpret_cast<float2*>(b + r0 * RS + 8 * n + 2 * cq) = make_float2(f0 * o[n][0], f0 * o[n][1]);
      *reinterpret_cast<float2*>(b + r1 * RS + 8 * n + 2 * cq) = make_float2(f1 * o[n][2], f1 * o[n][3]);
    }
  }
  __syncthreads();
  if (j == 0) {
    float L0 = 0.0f, L1 = 0.0f;
#pragma unroll
    for (int jj = 0; jj < WPH; jj++) {
      const float2 x0 = wml[(h + HPC * jj) * T + gq], x1 = wml[(h + HPC * jj) * T + gq + 8];
      L0 += x0.x == -INFINITY ? 0.0f : exp2f(x0.x - M0) * x0.y, L1 += x1.x == -INFINITY ? 0.0f : exp2f(x1.x - M1) * x1.y;
    }
#pragma unroll
    for (int n = 0; n < 16; n++) {
      float2 x0 = make_float2(f0 * o[n][0], f0 * o[n][1]), x1 = make_float2(f1 * o[n][2], f1 * o[n][3]);
#pragma unroll
      for (int jj = 0; jj < WPH - 1; jj++) {
        const float2 y0 = *reinterpret_cast<const float2*>(buf + jj * ROWS * RS + r0 * RS + 8 * n + 2 * cq);
        const float2 y1 = *reinterpret_cast<const float2*>(buf + jj * ROWS * RS + r1 * RS + 8 * n + 2 * cq);
        x0.x += y0.x, x0.y += y0.y, x1.x += y1.x, x1.y += y1.y;
      }
      float* pp = part + (size_t)rank * ROWS * HD;
      *reinterpret_cast<float2*>(pp + r0 * HD + 8 * n + 2 * cq) = x0, *reinterpret_cast<float2*>(pp + r1 * HD + 8 * n + 2 * cq) = x1;
    }
    if (cq == 0) pml[rank * ROWS + r0] = make_float2(M0, L0), pml[rank * ROWS + r1] = make_float2(M1, L1);
  }
  // the group's CTAs all done: rows r0 .. r1 - 1 of the group (two dims a thread) over its CTAs
  __syncthreads();
  if (tid == 0) {
    __threadfence();
    atomicAdd(a.cnt + 2 * grp, 1);
    while (ld_acq(a.cnt + 2 * grp) < NCH) {
    }
  }
  __syncthreads();
  STAMP(4);
  const int row = rank * ROWS / NCH + tid / 64, d = 2 * (tid % 64);
  if (row < (rank + 1) * ROWS / NCH) {
    float2 v[NCH], p[NCH];
#pragma unroll
    for (int c = 0; c < NCH; c++) v[c] = __ldcg(pml + c * ROWS + row), p[c] = __ldcg(reinterpret_cast<const float2*>(part + ((size_t)c * ROWS + row) * HD + d));
    float mx = -INFINITY, l = 0.0f, x = 0.0f, y = 0.0f;
#pragma unroll
    for (int c = 0; c < NCH; c++) mx = fmaxf(mx, v[c].x);
#pragma unroll
    for (int c = 0; c < NCH; c++) {
      const float e = exp2f(v[c].x - mx);
      l += e * v[c].y, x += e * p[c].x, y += e * p[c].y;
    }
    const int t = row % T, hh = g * (NH / NKV) + grp % (NH / NKV / HPC) * HPC + row / T;
    *reinterpret_cast<__nv_bfloat162*>(a.out + ((size_t)t * NH + hh) * HD + d) = __floats2bfloat162_rn(x / l, y / l);
  }
  STAMP(5);
  if (tid == 0 && atomicAdd(a.cnt + 2 * grp + 1, 1) == NCH - 1) a.cnt[2 * grp] = 0, a.cnt[2 * grp + 1] = 0;
}
}  // namespace

extern "C" int gla_sizes(int* o) {  // args' size, CTAs, shared memory, keys covered, floats of part, float2s of ml, ints of cnt
  o[0] = sizeof(AArgs), o[1] = GRID, o[2] = SMEM, o[3] = NCH * KC, o[4] = NG * NCH * ROWS * HD, o[5] = NG * NCH * ROWS, o[6] = 2 * NG;
  return 0;
}
extern "C" int gla_run(const void* args, void* stream) {
  static bool init = false;
  if (!init) cudaFuncSetAttribute(gla, cudaFuncAttributeMaxDynamicSharedMemorySize, SMEM), init = true;
  cudaLaunchConfig_t cfg = {};
  cfg.gridDim = dim3(GRID), cfg.blockDim = dim3(NW * 32), cfg.dynamicSmemBytes = SMEM, cfg.stream = (cudaStream_t)stream;
  cudaLaunchAttribute at[1];
  at[0].id = cudaLaunchAttributeProgrammaticStreamSerialization, at[0].val.programmaticStreamSerializationAllowed = 1;
  cfg.attrs = at, cfg.numAttrs = 1;
  return (int)cudaLaunchKernelEx(&cfg, gla, *reinterpret_cast<const AArgs*>(args));
}
