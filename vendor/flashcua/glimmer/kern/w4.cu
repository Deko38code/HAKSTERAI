// y[M, N] = x[M, K] @ W^T for M <= 16 tokens, W in NVFP4 (e2m1 codes, an e4m3 scale per 16 values, one fp32 global scale), x and y bf16.
// Weights are repacked so that one warp's 512 bytes are the B fragments of an 8 x 128 block (each lane: 16 bytes, 8 k16 steps).
// K is split in S parts; a CTA holds its part of x as f16 A fragments in shared memory. Each warp takes an equal range of
// (16 outputs x 128 k) tasks, keeps the sums of its current 16 outputs in registers and adds them to an fp32 buffer when it moves on.
// The warp that completes an output block (counted per block) scales it, writes bf16 and clears the buffer for the next launch.
#include <cuda_bf16.h>
#include <cuda_fp16.h>
#include <cuda_runtime.h>
#include <cstdint>

#define DI __device__ __forceinline__
constexpr int WARPS = 16, D = 4;  // warps per CTA, tasks in flight per warp

DI void e2m1x4(uint32_t src, uint32_t (&o)[4]) {  // 4 bytes of two codes each -> 4 f16x2, low nibble to the low half
  asm("{\n .reg .b8 b0, b1, b2, b3;\n mov.b32 {b0, b1, b2, b3}, %4;\n cvt.rn.f16x2.e2m1x2 %0, b0;\n cvt.rn.f16x2.e2m1x2 %1, b1;\n"
      " cvt.rn.f16x2.e2m1x2 %2, b2;\n cvt.rn.f16x2.e2m1x2 %3, b3;\n}"
      : "=r"(o[0]), "=r"(o[1]), "=r"(o[2]), "=r"(o[3]) : "r"(src));
}
DI uint32_t e4m3x2(uint32_t s) {  // the low two bytes -> f16x2
  uint32_t o;
  asm("{\n .reg .b16 lo, hi;\n mov.b32 {lo, hi}, %1;\n cvt.rn.f16x2.e4m3x2 %0, lo;\n}" : "=r"(o) : "r"(s));
  return o;
}
DI uint32_t hmul2(uint32_t a, uint32_t b) { uint32_t o; asm("mul.rn.f16x2 %0, %1, %2;" : "=r"(o) : "r"(a), "r"(b)); return o; }
DI uint32_t lo2(uint32_t h) { return __byte_perm(h, h, 0x1010); }  // {lo, lo}
DI uint32_t hi2(uint32_t h) { return __byte_perm(h, h, 0x3232); }  // {hi, hi}
DI void mma(float (&c)[4], const uint4& a, uint32_t b0, uint32_t b1) {
  asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
               : "+f"(c[0]), "+f"(c[1]), "+f"(c[2]), "+f"(c[3])
               : "r"(a.x), "r"(a.y), "r"(a.z), "r"(a.w), "r"(b0), "r"(b1));
}
DI uint4 ldw(const uint4* p) { uint4 r; asm volatile("ld.global.nc.L1::no_allocate.v4.u32 {%0,%1,%2,%3}, [%4];" : "=r"(r.x), "=r"(r.y), "=r"(r.z), "=r"(r.w) : "l"(p)); return r; }
DI uint2 lds2(const uint2* p) { uint2 r; asm volatile("ld.global.nc.L1::no_allocate.v2.u32 {%0,%1}, [%2];" : "=r"(r.x), "=r"(r.y) : "l"(p)); return r; }
DI void red2(float* p, float a, float b) { asm volatile("red.relaxed.gpu.global.add.v2.f32 [%0], {%1, %2};" ::"l"(p), "f"(a), "f"(b) : "memory"); }
DI uint32_t pack_h2(__nv_bfloat16 a, __nv_bfloat16 b) {  // two bf16 -> f16x2 (exact for the values a layer sees)
  __half2 h = __floats2half2_rn(__bfloat162float(a), __bfloat162float(b));
  return *reinterpret_cast<uint32_t*>(&h);
}

struct Args {
  const __nv_bfloat16* x; int ldx, M, K;
  const uint4* wq; const uint2* ws; const float* g; int N;
  __nv_bfloat16* y; int ldy;
  float* acc; unsigned* cnt; int S;
};

__global__ void __launch_bounds__(WARPS * 32, 1) w4(const __grid_constant__ Args a) {
  extern __shared__ uint4 sa[];  // A fragments of this CTA's part of K: [k16][lane]
  const int lane = threadIdx.x & 31, warp = threadIdx.x >> 5, g = lane >> 2, t = lane & 3;
  const int S = a.S, q = blockIdx.x % S, ctas = gridDim.x / S, cq = blockIdx.x / S;
  if (cq >= ctas) return;
  const int KC = a.K / 128, KCs = KC / S, K16s = KCs * 8, k0 = q * KCs * 128;
  for (int i = threadIdx.x; i < K16s * 32; i += blockDim.x) {
    const int j = i >> 5, l = i & 31, r = l >> 2, c = k0 + j * 16 + (l & 3) * 2;
    const __nv_bfloat16 z = __float2bfloat16(0.f);
    auto at = [&](int row, int col) { return row < a.M ? a.x[(size_t)row * a.ldx + col] : z; };
    sa[i] = make_uint4(pack_h2(at(r, c), at(r, c + 1)), pack_h2(at(r + 8, c), at(r + 8, c + 1)), pack_h2(at(r, c + 8), at(r, c + 9)),
                       pack_h2(at(r + 8, c + 8), at(r + 8, c + 9)));
  }
  __syncthreads();

  const int NB = a.N / 16, T = NB * KCs, W = ctas * WARPS, w = cq * WARPS + warp;
  const int t0 = (int)((long long)T * w / W), t1 = (int)((long long)T * (w + 1) / W);
  if (t0 >= t1) return;
  uint4 wv[D][2]; uint2 sv[D][2];
  auto load = [&](int i, uint4 (&wd)[2], uint2 (&sd)[2]) {
    const int nb = i / KCs, c = q * KCs + i % KCs;
#pragma unroll
    for (int h = 0; h < 2; ++h) {
      const size_t blk = (size_t)(2 * nb + h) * KC + c;
      wd[h] = ldw(a.wq + blk * 32 + lane);
      sd[h] = lds2(a.ws + blk * 8 + g);
    }
  };
  float acc[2][4] = {};
  int cur = t0 / KCs, done = 0;
  auto flush = [&]() {
    float* base = a.acc + cur * 16 + 2 * t;
#pragma unroll
    for (int h = 0; h < 2; ++h) {
      if (g < a.M) red2(base + (size_t)g * a.N + h * 8, acc[h][0], acc[h][1]);
      if (g + 8 < a.M) red2(base + (size_t)(g + 8) * a.N + h * 8, acc[h][2], acc[h][3]);
#pragma unroll
      for (int k = 0; k < 4; ++k) acc[h][k] = 0.f;
    }
    __threadfence();
    __syncwarp();
    unsigned old = 0;
    if (lane == 0) old = atomicAdd(a.cnt + cur, (unsigned)done);
    old = __shfl_sync(~0u, old, 0);
    if (old + done == (unsigned)KC) {  // the last part of this block: scale, round, clear
      __threadfence();
      const float gs = *a.g;
      for (int e = lane; e < a.M * 16; e += 32) {
        const int r = e >> 4, n = cur * 16 + (e & 15);
        float* p = a.acc + (size_t)r * a.N + n;
        a.y[(size_t)r * a.ldy + n] = __float2bfloat16(__ldcg(p) * gs);
        __stcg(p, 0.f);
      }
      if (lane == 0) a.cnt[cur] = 0;
    }
    done = 0;
  };
#pragma unroll
  for (int d = 0; d < D; ++d)
    if (t0 + d < t1) load(t0 + d, wv[d], sv[d]);
  for (int base = t0; base < t1; base += D) {
#pragma unroll
    for (int d = 0; d < D; ++d) {
      const int i = base + d;
      if (i >= t1) break;
      const int nb = i / KCs, kc = i % KCs;
      if (nb != cur) { flush(); cur = nb; }
      const uint4* ap = sa + (size_t)kc * 8 * 32 + lane;
#pragma unroll
      for (int h = 0; h < 2; ++h) {
        const uint32_t ww[4] = {wv[d][h].x, wv[d][h].y, wv[d][h].z, wv[d][h].w}, ss[2] = {sv[d][h].x, sv[d][h].y};
#pragma unroll
        for (int p = 0; p < 4; ++p) {  // k16 steps 2p, 2p + 1
          uint32_t b[4];
          e2m1x4(ww[p], b);
          const uint32_t s2 = e4m3x2(ss[p >> 1] >> ((p & 1) * 16));
          const uint32_t s0 = lo2(s2), s1 = hi2(s2);
#if defined(NO_MMA)
          { const uint4 A0 = ap[(2 * p) * 32], A1 = ap[(2 * p + 1) * 32];
            acc[h][0] += __uint_as_float((hmul2(b[0], s0) ^ hmul2(b[1], s0) ^ A0.x ^ A1.y) & 0x3ff); acc[h][1] += __uint_as_float((hmul2(b[2], s1) ^ hmul2(b[3], s1) ^ A0.z ^ A1.w) & 0x3ff); }
#elif defined(NO_DQ)
          mma(acc[h], ap[(2 * p) * 32], b[0] ^ s0, b[1]);
          mma(acc[h], ap[(2 * p + 1) * 32], b[2] ^ s1, b[3]);
#elif defined(NO_SMEM)
          mma(acc[h], make_uint4(p, h, lane, 1), hmul2(b[0], s0), hmul2(b[1], s0));
          mma(acc[h], make_uint4(p, h, lane, 2), hmul2(b[2], s1), hmul2(b[3], s1));
#else
          mma(acc[h], ap[(2 * p) * 32], hmul2(b[0], s0), hmul2(b[1], s0));
          mma(acc[h], ap[(2 * p + 1) * 32], hmul2(b[2], s1), hmul2(b[3], s1));
#endif
        }
      }
      ++done;
      if (i + D < t1) load(i + D, wv[d], sv[d]);
    }
  }
  flush();
}

extern "C" int glw4_run(const void* x, int ldx, int M, int K, const void* wq, const void* ws, const float* g, int N, void* y, int ldy, float* acc,
                        unsigned* cnt, int S, int ctas, void* stream) {
  if (M > 16 || K % (128 * S) || N % 16) return 1;
  const int smem = K / S / 16 * 512;
  static int set = 0;
  if (smem > set) {
    if (cudaFuncSetAttribute(w4, cudaFuncAttributeMaxDynamicSharedMemorySize, smem)) return 2;
    set = smem;
  }
  Args a{(const __nv_bfloat16*)x, ldx, M, K, (const uint4*)wq, (const uint2*)ws, g, N, (__nv_bfloat16*)y, ldy, acc, cnt, S};
  w4<<<ctas / S * S, WARPS * 32, smem, (cudaStream_t)stream>>>(a);
  return (int)cudaGetLastError();
}
