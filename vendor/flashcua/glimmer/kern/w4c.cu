// y[M, N] = (x[M, K] @ W^T) * g for M <= 16 tokens: W in NVFP4 (e2m1 codes, an e4m3 scale per 16 values, a global fp32 scale g), x and y bf16.
// A cluster of S CTAs owns a range of 32-output blocks; CTA rank q of the cluster takes the q-th of S parts of K, holds that part of x
// in shared memory (one bulk copy per row, then converted to f16 in place) and streams the weights of its (block, 128-k chunk) tasks
// straight into registers, D tasks ahead. Warps add their sums into the CTA's fp32 buffer; the S buffers are added over DSMEM.
// Weights are repacked as [N / 32][K / 128][4 n8 blocks][32 lanes][16 bytes], the mma B fragments of 8 k16 steps per lane, and scales as
// [N / 32][K / 128][4][8 rows][8 k16 steps].
#include <cuda_bf16.h>
#include <cuda_fp16.h>
#include <cuda_runtime.h>
#include <cstdint>

#define DI __device__ __forceinline__
#ifndef WARPS
#define WARPS 8
#endif
#ifndef DEPTH
#define DEPTH 6
#endif
#ifndef PDL
#define PDL 1
#endif
constexpr int NT = 4;  // n8 blocks of a task

DI uint32_t sa(const void* p) { return (uint32_t)__cvta_generic_to_shared(p); }
DI void e2m1x4(uint32_t src, uint32_t (&o)[4]) {
  asm("{\n .reg .b8 b0, b1, b2, b3;\n mov.b32 {b0, b1, b2, b3}, %4;\n cvt.rn.f16x2.e2m1x2 %0, b0;\n cvt.rn.f16x2.e2m1x2 %1, b1;\n"
      " cvt.rn.f16x2.e2m1x2 %2, b2;\n cvt.rn.f16x2.e2m1x2 %3, b3;\n}"
      : "=r"(o[0]), "=r"(o[1]), "=r"(o[2]), "=r"(o[3]) : "r"(src));
}
DI uint32_t e4m3x2(uint32_t s) {
  uint32_t o;
  asm("{\n .reg .b16 lo, hi;\n mov.b32 {lo, hi}, %1;\n cvt.rn.f16x2.e4m3x2 %0, lo;\n}" : "=r"(o) : "r"(s));
  return o;
}
DI uint32_t hmul2(uint32_t a, uint32_t b) { uint32_t o; asm("mul.rn.f16x2 %0, %1, %2;" : "=r"(o) : "r"(a), "r"(b)); return o; }
DI void mma(float (&c)[4], const uint32_t (&a)[4], uint32_t b0, uint32_t b1) {
  asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32 {%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
               : "+f"(c[0]), "+f"(c[1]), "+f"(c[2]), "+f"(c[3]) : "r"(a[0]), "r"(a[1]), "r"(a[2]), "r"(a[3]), "r"(b0), "r"(b1));
}
DI void ldsm4(uint32_t (&r)[4], uint32_t addr) {
  asm volatile("ldmatrix.sync.aligned.m8n8.x4.shared.b16 {%0,%1,%2,%3}, [%4];" : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]) : "r"(addr));
}
DI uint4 ldw(const uint4* p) {
  uint4 r;
  asm volatile("ld.global.nc.L1::no_allocate.v4.u32 {%0,%1,%2,%3}, [%4];" : "=r"(r.x), "=r"(r.y), "=r"(r.z), "=r"(r.w) : "l"(p));
  return r;
}
DI uint2 lds2g(const uint2* p) { uint2 r; asm volatile("ld.global.nc.L1::no_allocate.v2.u32 {%0,%1}, [%2];" : "=r"(r.x), "=r"(r.y) : "l"(p)); return r; }
DI uint32_t cluster_rank() { uint32_t r; asm volatile("mov.u32 %0, %%cluster_ctarank;" : "=r"(r)); return r; }
DI uint32_t cluster_id() { uint32_t r; asm volatile("mov.u32 %0, %%clusterid.x;" : "=r"(r)); return r; }
DI uint32_t n_clusters() { uint32_t r; asm volatile("mov.u32 %0, %%nclusterid.x;" : "=r"(r)); return r; }
DI void cluster_sync() {
  asm volatile("barrier.cluster.arrive.release.aligned;\nbarrier.cluster.wait.acquire.aligned;" ::: "memory");
}
DI float ld_dsmem(uint32_t local, uint32_t rank) {
  uint32_t r; float v;
  asm volatile("mapa.shared::cluster.u32 %0, %1, %2;" : "=r"(r) : "r"(local), "r"(rank));
  asm volatile("ld.shared::cluster.f32 %0, [%1];" : "=f"(v) : "r"(r) : "memory");
  return v;
}

#ifdef PROF
__device__ unsigned long long g_prof[2048][8];
DI unsigned long long gtime() { unsigned long long t; asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t)); return t; }
#define STAMP(i) do { if (threadIdx.x == 0) g_prof[blockIdx.x][i] = gtime(); } while (0)
#else
#define STAMP(i)
#endif
struct Args {
  const __nv_bfloat16* x; int ldx, M, K;
  const uint4* wq; const uint2* ws; const float* g; int N;
  __nv_bfloat16* y; int ldy;
};

__global__ void __launch_bounds__(WARPS * 32, 1) w4c(const __grid_constant__ Args a) {
  extern __shared__ __align__(128) uint8_t smem[];
  STAMP(0);
  const int lane = threadIdx.x & 31, warp = threadIdx.x >> 5, g = lane >> 2, t = lane & 3;
  const int S = (int)(gridDim.x / n_clusters()), q = (int)cluster_rank(), cl = (int)cluster_id(), CL = (int)n_clusters();
  const int KC = a.K / 128, KCs = KC / S, KP = KCs * 128, XST = KP * 2 + 16;  // x row stride in bytes (+16: no bank conflicts)
  const int NB = a.N / 32, nb0 = (int)((long long)NB * cl / CL), nbs = (int)((long long)NB * (cl + 1) / CL) - nb0;
  uint8_t* xs = smem;
  float* red = reinterpret_cast<float*>(smem + ((16 * XST + 127) & ~127));
  uint64_t* bar = reinterpret_cast<uint64_t*>(red + (S + 1) * nbs * 512);  // [0] x arrived, [1] the other ranks' sums arrived

  // this warp's tasks: (block, chunk) in [t0, t1) of nbs * KCs, block-major; prefetch DEPTH of them first
  const int T = nbs * KCs, t0 = (int)((long long)T * warp / WARPS), t1 = (int)((long long)T * (warp + 1) / WARPS);
  uint4 wv[DEPTH][NT]; uint2 sv[DEPTH][NT];
  int pnb = t0 / KCs, pkc = t0 % KCs;
  auto load = [&](uint4 (&wd)[NT], uint2 (&sd)[NT]) {
    const size_t blk = ((size_t)(nb0 + pnb) * KC + q * KCs + pkc) * NT;
#pragma unroll
    for (int j = 0; j < NT; ++j) { wd[j] = ldw(a.wq + (blk + j) * 32 + lane); sd[j] = lds2g(a.ws + (blk + j) * 8 + g); }
    if (++pkc == KCs) { pkc = 0; ++pnb; }
  };
  auto prefetch = [&]() {
#pragma unroll
    for (int d = 0; d < DEPTH; ++d)
      if (t0 + d < t1) load(wv[d], sv[d]);
  };
  uint64_t* done = bar + 1;
  if (warp) prefetch();
  if (threadIdx.x == 0) {
    asm volatile("mbarrier.init.shared::cta.b64 [%0], 1;" ::"r"(sa(bar)) : "memory");
    asm volatile("mbarrier.init.shared::cta.b64 [%0], %1;" ::"r"(sa(done)), "r"((S - 1) * WARPS * 32) : "memory");
    asm volatile("fence.mbarrier_init.release.cluster;" ::: "memory");
    asm volatile("griddepcontrol.wait;" ::: "memory");  // x comes from the previous kernel
    asm volatile("mbarrier.arrive.expect_tx.shared::cta.b64 _, [%0], %1;" ::"r"(sa(bar)), "r"(a.M * KP * 2) : "memory");
    for (int r = 0; r < a.M; ++r)
      asm volatile("cp.async.bulk.shared::cta.global.mbarrier::complete_tx::bytes [%0], [%1], %2, [%3];"
                   ::"r"(sa(xs + r * XST)), "l"(a.x + (size_t)r * a.ldx + q * KP), "r"(KP * 2), "r"(sa(bar)) : "memory");
  }
  if (!warp) prefetch();
  for (int i = threadIdx.x; i < nbs * 512; i += WARPS * 32) red[i] = 0.f;
  __syncthreads();
  asm volatile("barrier.cluster.arrive.relaxed.aligned;" ::: "memory");  // barriers set up (a release here would wait for the prefetches)
  STAMP(1);
  asm volatile("{\n .reg .pred p;\n W_%=:\n mbarrier.try_wait.parity.shared::cta.b64 p, [%0], 0;\n @!p bra W_%=;\n}\n" ::"r"(sa(bar)) : "memory");
  STAMP(2);
  for (int r = 0; r < a.M; ++r)  // bf16 -> f16 in place, 8 at a time
    for (int c = threadIdx.x; c < KP / 8; c += WARPS * 32) {
      uint4* p = reinterpret_cast<uint4*>(xs + r * XST) + c;
      uint4 v = *p; uint32_t* w = reinterpret_cast<uint32_t*>(&v);
#pragma unroll
      for (int k = 0; k < 4; ++k) asm("cvt.rn.f16x2.f32 %0, %1, %2;" : "=r"(w[k]) : "f"(__uint_as_float(w[k] & 0xffff0000u)), "f"(__uint_as_float(w[k] << 16)));
      *p = v;
    }
  __syncthreads();
  STAMP(3);

  float acc[NT][4] = {};
  int cnb = t0 / KCs, ckc = t0 % KCs;
  auto flush = [&]() {
    float* r = red + cnb * 512 + 2 * t;
#pragma unroll
    for (int j = 0; j < NT; ++j) {
      if (g < a.M) { atomicAdd(r + g * 32 + j * 8, acc[j][0]); atomicAdd(r + g * 32 + j * 8 + 1, acc[j][1]); }
      if (g + 8 < a.M) { atomicAdd(r + (g + 8) * 32 + j * 8, acc[j][2]); atomicAdd(r + (g + 8) * 32 + j * 8 + 1, acc[j][3]); }
#pragma unroll
      for (int k = 0; k < 4; ++k) acc[j][k] = 0.f;
    }
  };
  const uint32_t xa = sa(xs) + (lane & 15) * XST + (lane >> 4) * 16;
  for (int base = t0; base < t1; base += DEPTH) {
#pragma unroll
    for (int d = 0; d < DEPTH; ++d) {
      if (base + d >= t1) break;
      const uint32_t ak = xa + ckc * 256;
#pragma unroll
      for (int p = 0; p < 4; ++p) {  // k16 steps 2p, 2p + 1
        uint32_t A0[4], A1[4];
        ldsm4(A0, ak + p * 64); ldsm4(A1, ak + p * 64 + 32);
#pragma unroll
        for (int j = 0; j < NT; ++j) {
          const uint32_t w = p == 0 ? wv[d][j].x : p == 1 ? wv[d][j].y : p == 2 ? wv[d][j].z : wv[d][j].w;
          uint32_t b[4]; e2m1x4(w, b);
          const uint32_t s2 = e4m3x2((p < 2 ? sv[d][j].x : sv[d][j].y) >> ((p & 1) * 16));
          const uint32_t s0 = __byte_perm(s2, s2, 0x1010), s1 = __byte_perm(s2, s2, 0x3232);
          mma(acc[j], A0, hmul2(b[0], s0), hmul2(b[1], s0));
          mma(acc[j], A1, hmul2(b[2], s1), hmul2(b[3], s1));
        }
      }
      if (base + d + DEPTH < t1) load(wv[d], sv[d]);
      if (++ckc == KCs || base + d + 1 == t1) { flush(); ckc = 0; ++cnb; }
    }
  }
  __syncthreads();
  STAMP(4);
  asm volatile("barrier.cluster.wait.acquire.aligned;" ::: "memory");
  STAMP(5);
  // rank r owns elements [E r / S, E (r + 1) / S) of the cluster's outputs (row-major, M x nbs * 32): store the others' into their
  // buffer of this rank's sums, then tell them (every thread arrives for its own stores)
  const int E = a.M * nbs * 32, NC = nbs * 32, B = nbs * 512;
  auto own = [&](int r) { return (int)((long long)E * r / S); };
  auto off = [&](int e) { const int row = e / NC, c = e % NC; return (c >> 5) * 512 + row * 32 + (c & 31); };
  float* recv = red + B;  // [S][B]: recv[s] holds rank s's sums of the elements this rank owns
  for (int r = 0; r < S; ++r) {
    if (r == q) continue;
    for (int e = own(r) + threadIdx.x; e < own(r + 1); e += WARPS * 32) {
      const int o = off(e);
      uint32_t ra; asm volatile("mapa.shared::cluster.u32 %0, %1, %2;" : "=r"(ra) : "r"(sa(recv + q * B + o)), "r"(r));
      asm volatile("st.shared::cluster.f32 [%0], %1;" ::"r"(ra), "f"(red[o]) : "memory");
    }
    uint32_t rb; asm volatile("mapa.shared::cluster.u32 %0, %1, %2;" : "=r"(rb) : "r"(sa(done)), "r"(r));
    asm volatile("mbarrier.arrive.release.cluster.shared::cluster.b64 _, [%0];" ::"r"(rb) : "memory");
  }
  if (S > 1) asm volatile("{\n .reg .pred p;\n W_%=:\n mbarrier.try_wait.parity.acquire.cluster.shared::cta.b64 p, [%0], 0;\n @!p bra W_%=;\n}\n" ::"r"(sa(done)) : "memory");
  STAMP(6);
  const float gs = *a.g;
  for (int e = own(q) + threadIdx.x; e < own(q + 1); e += WARPS * 32) {
    const int o = off(e);
    float v = red[o];
    for (int r = 0; r < S; ++r) if (r != q) v += recv[r * B + o];
    a.y[(size_t)(e / NC) * a.ldy + nb0 * 32 + e % NC] = __float2bfloat16(v * gs);
  }
  STAMP(7);
}
#ifdef PROF
extern "C" void glw4c_prof(unsigned long long* out) { cudaMemcpyFromSymbol(out, g_prof, sizeof(g_prof)); }
#endif

static int smem_of(int M, int K, int N, int S, int CL) {
  const int KP = K / S, NB = N / 32, nbs = (NB + CL - 1) / CL;
  return ((16 * (KP * 2 + 16) + 127) & ~127) + (S + 1) * nbs * 512 * 4 + 32;
}

extern "C" int glw4c_clusters(int S, int smem) {  // how many clusters of S CTAs fit on the GPU at once
  cudaFuncSetAttribute(w4c, cudaFuncAttributeMaxDynamicSharedMemorySize, 232448);
  cudaFuncSetAttribute(w4c, cudaFuncAttributeNonPortableClusterSizeAllowed, 1);
  cudaLaunchConfig_t c = {}; cudaLaunchAttribute at[1];
  int sms; cudaDeviceGetAttribute(&sms, cudaDevAttrMultiProcessorCount, 0);
  c.gridDim = dim3(sms / S * S); c.blockDim = dim3(WARPS * 32); c.dynamicSmemBytes = smem;
  at[0].id = cudaLaunchAttributeClusterDimension; at[0].val.clusterDim.x = S; at[0].val.clusterDim.y = 1; at[0].val.clusterDim.z = 1;
  c.attrs = at; c.numAttrs = 1;
  int n = 0;
  if (cudaOccupancyMaxActiveClusters(&n, w4c, &c)) return -1;
  return n;
}

extern "C" int glw4c_run(const void* x, int ldx, int M, int K, const void* wq, const void* ws, const float* g, int N, void* y, int ldy, int S, int CL,
                         void* stream) {
  if (M > 16 || K % (128 * S) || N % 32 || (ldx * 2) % 16) return 1;
  const int smem = smem_of(M, K, N, S, CL);
  if (smem > 232448) return 3;
  static bool once = false;
  if (!once) {
    cudaFuncSetAttribute(w4c, cudaFuncAttributeMaxDynamicSharedMemorySize, 232448);
    cudaFuncSetAttribute(w4c, cudaFuncAttributeNonPortableClusterSizeAllowed, 1);
    once = true;
  }
  Args a{(const __nv_bfloat16*)x, ldx, M, K, (const uint4*)wq, (const uint2*)ws, g, N, (__nv_bfloat16*)y, ldy};
  cudaLaunchConfig_t c = {}; cudaLaunchAttribute at[2];
  c.gridDim = dim3(CL * S); c.blockDim = dim3(WARPS * 32); c.dynamicSmemBytes = smem; c.stream = (cudaStream_t)stream;
  at[0].id = cudaLaunchAttributeClusterDimension; at[0].val.clusterDim.x = S; at[0].val.clusterDim.y = 1; at[0].val.clusterDim.z = 1;
  at[1].id = cudaLaunchAttributeProgrammaticStreamSerialization; at[1].val.programmaticStreamSerializationAllowed = PDL;
  c.attrs = at; c.numAttrs = 2;
  if (cudaLaunchKernelEx(&c, w4c, a)) return 2;
  return (int)cudaGetLastError();
}
