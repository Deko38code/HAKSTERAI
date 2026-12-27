// Device helpers for the Qwen4 decode kernels on sm_103: mbarriers, bulk copies, tcgen05, self-validating sums.
#pragma once
#include <cstdint>
#include <cuda_runtime.h>
#include <cuda_bf16.h>
#include <cuda_fp8.h>

#ifndef Q4K_NAP
#define Q4K_NAP 40  // ns between two looks at a missing word
#endif

namespace q4 {
typedef __nv_bfloat16 bf16;
#define DI __device__ __forceinline__

DI uint32_t sa(const void* p) { return (uint32_t)__cvta_generic_to_shared(p); }
DI void mbar_init(uint64_t* b, int n) { asm volatile("mbarrier.init.shared::cta.b64 [%0], %1;" ::"r"(sa(b)), "r"(n) : "memory"); }
DI void mbar_expect(uint64_t* b, uint32_t bytes) {
  asm volatile("mbarrier.arrive.expect_tx.shared::cta.b64 _, [%0], %1;" ::"r"(sa(b)), "r"(bytes) : "memory");
}
DI void mbar_wait(uint64_t* b, uint32_t parity) {
  asm volatile("{\n .reg .pred p;\n W_%=:\n mbarrier.try_wait.parity.shared::cta.b64 p, [%0], %1;\n @!p bra W_%=;\n}\n" ::"r"(sa(b)), "r"(parity) : "memory");
}
DI void bulk_load(void* s, const void* g, uint32_t bytes, uint64_t* bar, uint64_t pol) {
  asm volatile("cp.async.bulk.shared::cta.global.mbarrier::complete_tx::bytes.L2::cache_hint [%0], [%1], %2, [%3], %4;" ::"r"(sa(s)), "l"(g), "r"(bytes),
               "r"(sa(bar)), "l"(pol) : "memory");
}
DI uint64_t evict_first() { uint64_t p; asm volatile("createpolicy.fractional.L2::evict_first.b64 %0, 1.0;" : "=l"(p)); return p; }
DI uint64_t evict_normal() { uint64_t p; asm volatile("createpolicy.fractional.L2::evict_normal.b64 %0, 1.0;" : "=l"(p)); return p; }
// lane 0's value on every lane: the compiler then keeps it, and what is computed from it, in uniform registers. The instructions that take
// uniform operands (tcgen05, bulk copies) are wrapped in a loop over the lanes otherwise.
DI uint32_t uni(uint32_t x) { return __shfl_sync(~0u, x, 0); }
DI int uni(int x) { return __shfl_sync(~0u, x, 0); }
DI uint64_t uni(uint64_t x) { return __shfl_sync(~0u, (unsigned long long)x, 0); }
DI void mbar_expect_if(uint32_t b, uint32_t bytes, int issue) {
  asm volatile("{\n .reg .pred q;\n setp.ne.b32 q, %2, 0;\n @q mbarrier.arrive.expect_tx.shared::cta.b64 _, [%0], %1;\n}\n" ::"r"(b), "r"(bytes), "r"(issue) : "memory");
}
DI void bulk_load_if(uint32_t s, uint64_t g, uint32_t bytes, uint32_t bar, uint64_t pol, int issue) {
  asm volatile("{\n .reg .pred q;\n setp.ne.b32 q, %5, 0;\n"
               " @q cp.async.bulk.shared::cta.global.mbarrier::complete_tx::bytes.L2::cache_hint [%0], [%1], %2, [%3], %4;\n}\n" ::"r"(s), "l"(g), "r"(bytes), "r"(bar),
               "l"(pol), "r"(issue) : "memory");
}
DI void mbar_arrive(uint64_t* b) { asm volatile("mbarrier.arrive.shared::cta.b64 _, [%0];" ::"r"(sa(b)) : "memory"); }
DI void bar_sync(int id, int n) { asm volatile("bar.sync %0, %1;" ::"r"(id), "r"(n) : "memory"); }
DI void fence_async() { asm volatile("fence.proxy.async.shared::cta;" ::: "memory"); }

// ---- tcgen05: M = 128 weight rows, N = 8 tokens, bf16 x bf16 -> f32
constexpr uint32_t IDESC_BF16 = (1u << 4) | (1u << 7) | (1u << 10) | (1u << 17) | (8u << 24);
DI void tc_before() { asm volatile("tcgen05.fence::before_thread_sync;" ::: "memory"); }
DI void tc_after() { asm volatile("tcgen05.fence::after_thread_sync;" ::: "memory"); }
DI void tc_alloc(uint32_t* dst, int cols) {
  asm volatile("tcgen05.alloc.cta_group::1.sync.aligned.shared::cta.b32 [%0], %1;" ::"r"(sa(dst)), "r"(cols) : "memory");
  asm volatile("tcgen05.relinquish_alloc_permit.cta_group::1.sync.aligned;" ::: "memory");
}
DI void tc_free(uint32_t t, int cols) { asm volatile("tcgen05.dealloc.cta_group::1.sync.aligned.b32 %0, %1;" ::"r"(t), "r"(cols) : "memory"); }
constexpr uint32_t IDESC_F8 = (1u << 4) | (1u << 17) | (8u << 24);  // e4m3 x e4m3 -> f32, K = 32 per step
DI uint32_t f8x2(float a, float b) {  // two e4m3 codes, a in the low byte
  uint16_t r;
  asm("cvt.rn.satfinite.e4m3x2.f32 %0, %2, %1;" : "=h"(r) : "f"(a), "f"(b));
  return r;
}
enum Kind { KBF, KF8, KNV };
constexpr uint32_t IDESC_NV = (1u << 7) | (1u << 10) | (1u << 17) | (8u << 24);
// One product of the issuing warp, which runs converged: one elected lane issues (a predicate, no branch). A from tensor memory (TS: a parked
// stage, 8 columns per k step, at ta) or from shared memory (descriptor a). KNV (K = 64 per step): the block scales of both sides at sfa, sfb.
template <int KIND, bool TS>
DI void tc_mma(uint32_t d, uint32_t ta, uint64_t a, uint64_t b, uint32_t sfa, uint32_t sfb, uint32_t acc, int issue) {
#define Q4_HEAD "{\n .reg .pred p, q;\n setp.ne.b32 p, %4, 0;\n setp.ne.b32 q, %5, 0;\n @q tcgen05.mma.cta_group::1.kind::"
#define Q4_MMA(NAME, ID)                                                                                                                                   \
  if (TS) asm volatile(Q4_HEAD NAME " [%0], [%1], %2, %3, p;\n}\n" ::"r"(d), "r"(ta), "l"(b), "r"(ID), "r"(acc), "r"(issue) : "memory");                 \
  else asm volatile(Q4_HEAD NAME " [%0], %1, %2, %3, p;\n}\n" ::"r"(d), "l"(a), "l"(b), "r"(ID), "r"(acc), "r"(issue) : "memory")
  if constexpr (KIND == KF8) {
    Q4_MMA("f8f6f4", IDESC_F8);
  } else if constexpr (KIND == KBF) {
    Q4_MMA("f16", IDESC_BF16);
  } else if constexpr (TS) {
    asm volatile(Q4_HEAD "mxf4nvf4.block_scale.block16 [%0], [%1], %2, %3, [%6], [%7], p;\n}\n" ::"r"(d), "r"(ta), "l"(b), "r"(IDESC_NV), "r"(acc), "r"(issue), "r"(sfa), "r"(sfb) : "memory");
  } else {
    asm volatile(Q4_HEAD "mxf4nvf4.block_scale.block16 [%0], %1, %2, %3, [%6], [%7], p;\n}\n" ::"r"(d), "l"(a), "l"(b), "r"(IDESC_NV), "r"(acc), "r"(issue), "r"(sfa), "r"(sfb) : "memory");
  }
#undef Q4_MMA
#undef Q4_HEAD
}
// 32 rows x 16 bytes of scales to 4 columns of every lane quadrant
DI void tc_cp_sf(uint32_t t, uint32_t s, int issue) {
  const uint64_t d = ((uint64_t)((128u >> 4) | (1u << 14)) << 32) | ((s >> 4) & 0x3FFF);
  asm volatile("{\n .reg .pred q;\n setp.ne.b32 q, %2, 0;\n @q tcgen05.cp.cta_group::1.32x128b.warpx4 [%0], %1;\n}\n" ::"r"(t), "l"(d), "r"(issue) : "memory");
}
DI uint32_t fp4x2(float a, float b) {  // two e2m1 codes, a in the low nibble
  uint32_t r;
  asm("{\n .reg .b8 q;\n cvt.rn.satfinite.e2m1x2.f32 q, %2, %1;\n cvt.u32.u8 %0, q;\n}" : "=r"(r) : "f"(a), "f"(b));
  return r;
}
DI uint32_t f8code(float a) { return f8x2(a, 0.0f) & 255u; }
DI void tc_commit_at(uint32_t bar, int issue) {
  asm volatile("{\n .reg .pred q;\n setp.ne.b32 q, %1, 0;\n @q tcgen05.commit.cta_group::1.mbarrier::arrive::one.shared::cluster.b64 [%0];\n}\n" ::"r"(bar), "r"(issue) : "memory");
}
DI void mbar_wait_at(uint32_t b, uint32_t parity) {
  asm volatile("{\n .reg .pred p;\n W_%=:\n mbarrier.try_wait.parity.shared::cta.b64 p, [%0], %1;\n @!p bra W_%=;\n}\n" ::"r"(b), "r"(parity) : "memory");
}
DI bool mbar_test_at(uint32_t b, uint32_t parity) {
  uint32_t p;
  asm volatile("{\n .reg .pred P;\n mbarrier.test_wait.parity.shared::cta.b64 P, [%1], %2;\n selp.b32 %0, 1, 0, P;\n}\n" : "=r"(p) : "r"(b), "r"(parity) : "memory");
  return p != 0;
}
DI void tc_commit_if(uint64_t* bar, int issue) {
  asm volatile("{\n .reg .pred q;\n setp.ne.b32 q, %1, 0;\n @q tcgen05.commit.cta_group::1.mbarrier::arrive::one.shared::cluster.b64 [%0];\n}\n" ::"r"(sa(bar)), "r"(issue) : "memory");
}
DI void tc_cp_a(uint32_t t, uint64_t desc, int issue) {
  asm volatile("{\n .reg .pred q;\n setp.ne.b32 q, %2, 0;\n @q tcgen05.cp.cta_group::1.128x256b [%0], %1;\n}\n" ::"r"(t), "l"(desc), "r"(issue) : "memory");
}
DI bool mbar_test(uint64_t* b, uint32_t parity) {
  uint32_t p;
  asm volatile("{\n .reg .pred P;\n mbarrier.test_wait.parity.shared::cta.b64 P, [%1], %2;\n selp.b32 %0, 1, 0, P;\n}\n" : "=r"(p) : "r"(sa(b)), "r"(parity) : "memory");
  return p != 0;
}
DI void tc_commit(uint64_t* bar) {
  asm volatile("tcgen05.commit.cta_group::1.mbarrier::arrive::one.shared::cluster.b64 [%0];" ::"r"(sa(bar)) : "memory");
}
DI void tc_ld8(uint32_t t, float (&v)[8]) {
  uint32_t r[8];
  asm volatile("tcgen05.ld.sync.aligned.32x32b.x8.b32 {%0, %1, %2, %3, %4, %5, %6, %7}, [%8];"
               : "=r"(r[0]), "=r"(r[1]), "=r"(r[2]), "=r"(r[3]), "=r"(r[4]), "=r"(r[5]), "=r"(r[6]), "=r"(r[7]) : "r"(t) : "memory");
  asm volatile("tcgen05.wait::ld.sync.aligned;" ::: "memory");
#pragma unroll
  for (int i = 0; i < 8; i++) v[i] = __uint_as_float(r[i]);
}
// K-major matrices without swizzle, core matrices of 8 rows x 16 bytes. A: [k step of 32 bytes][row group][2][8 rows][16 B]
// (stride 128 B along K, 256 B between row groups); B (8 rows): [16-byte group][8 rows][16 B]
DI uint64_t desc_a(uint32_t s) { return ((uint64_t)((256u >> 4) | (1u << 14)) << 32) | ((s >> 4) & 0x3FFF) | ((128u >> 4) << 16); }
DI uint64_t desc_b(uint32_t s) { return ((uint64_t)((1024u >> 4) | (1u << 14)) << 32) | ((s >> 4) & 0x3FFF) | ((128u >> 4) << 16); }
constexpr int A_STEP = 128 * 32, B_STEP = 256;  // bytes of one K = 16 step
DI int elect_lane() {
  int p;
  asm("{\n .reg .pred P;\n elect.sync _|P, 0xffffffff;\n selp.b32 %0, 1, 0, P;\n}\n" : "=r"(p));
  return p;
}
DI float warp_max(float x) {
  asm volatile("redux.sync.max.f32 %0, %0, 0xffffffff;" : "+f"(x));
  return x;
}
DI bool elect() {
  uint32_t p;
  asm volatile("{\n .reg .pred P;\n elect.sync _|P, 0xffffffff;\n selp.b32 %0, 1, 0, P;\n}\n" : "=r"(p));
  return p != 0;
}

// ---- self-validating sums: a 64-bit word is (sum of round(v * 2^28)) * 256 + the number of parts added. Integer adds: the result does
// not depend on the order of arrival, and a reader knows a word is complete from the word alone (no fence, no counter)
DI void acc_add(unsigned long long* p, float v) {
  const long long fx = __float2ll_rn(v * 268435456.0f);
  asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p), "l"((unsigned long long)(fx << 8) + 1ull) : "memory");
}
DI void acc_add_n(unsigned long long* p, float v, uint32_t n) {  // a part that counts n times
  const long long fx = __float2ll_rn(v * 268435456.0f);
  asm volatile("red.relaxed.gpu.global.add.u64 [%0], %1;" ::"l"(p), "l"((unsigned long long)(fx << 8) + n) : "memory");
}
DI float acc_wait(const unsigned long long* p, uint32_t parts) {
  unsigned long long v;
  do asm volatile("ld.relaxed.gpu.global.b64 %0, [%1];" : "=l"(v) : "l"(p) : "memory");
  while (((uint32_t)v & 255u) != parts);
  return (float)((long long)v >> 8) * (1.0f / 268435456.0f);
}
// N words at once (`stride` words apart): all loads are in flight together, then re-polled until every word is complete
template <int T>
DI void acc_wait_n(const unsigned long long* p, int stride, uint32_t parts, float (&o)[T]) {
  unsigned long long v[T];
  bool ok;
  do {
#pragma unroll
    for (int t = 0; t < T; t++) asm volatile("ld.relaxed.gpu.global.b64 %0, [%1];" : "=l"(v[t]) : "l"(p + (size_t)t * stride) : "memory");
    ok = true;
#pragma unroll
    for (int t = 0; t < T; t++) ok &= ((uint32_t)v[t] & 255u) == parts;
  } while (!ok);
#pragma unroll
  for (int t = 0; t < T; t++) o[t] = (float)((long long)v[t] >> 8) * (1.0f / 268435456.0f);
}
DI unsigned long long ld64(const unsigned long long* p) {
  unsigned long long v;
  asm volatile("ld.relaxed.gpu.global.b64 %0, [%1];" : "=l"(v) : "l"(p) : "memory");
  return v;
}
// N sums at the addresses at(i): all loads in flight together, again after a pause until each has all its parts. PRE: a long wait is
// expected. Either way one lane of the warp watches one word until it is complete before anyone reads: hundreds of threads looking again
// and again for words on as many cache lines take the link to L2 away from the weight stream.
#ifndef Q4K_WATCH
#define Q4K_WATCH 0
#endif
constexpr bool WATCH = Q4K_WATCH;
// a look after the first one only loads the words that were not complete: repeated loads of everything fill the SM's link and hold up its own sums
#ifndef Q4K_MISS
#define Q4K_MISS 0
#endif
// (who: the lanes that call; watch: the one that watches)
template <int N, bool PRE = false, class F>
DI void acc_poll(F at, uint32_t parts, float (&o)[N], uint32_t who, bool watch) {
  unsigned long long v[N];
  if (WATCH || PRE) {
    if (watch) while (((uint32_t)ld64(at(0)) & 255u) != parts) __nanosleep(PRE ? Q4K_NAP * 3 : Q4K_NAP);
    __syncwarp(who);
  }
#pragma unroll
  for (int i = 0; i < N; i++) v[i] = ~(unsigned long long)parts;
  for (;;) {
#pragma unroll
    for (int i = 0; i < N; i++)
      if (!Q4K_MISS || (((uint32_t)v[i] ^ parts) & 255u)) v[i] = ld64(at(i));
    uint32_t bad = 0;
#pragma unroll
    for (int i = 0; i < N; i++) bad |= (uint32_t)v[i] ^ parts;
    if (!(bad & 255u)) break;
    __nanosleep(Q4K_NAP);
  }
#pragma unroll
  for (int i = 0; i < N; i++) o[i] = (float)((long long)v[i] >> 8) * (1.0f / 268435456.0f);
}
// ---- tagged words: one writer; a float's upper 24 bits and an 8-bit tag that differs between consecutive writes of the same word, so
// nothing needs to be cleared. 64-bit words {value, 32-bit tag} for the routes.
DI void tag_put(uint32_t* p, float v, uint32_t tag) {
  asm volatile("st.relaxed.gpu.global.b32 [%0], %1;" ::"l"(p), "r"((__float_as_uint(v) & ~255u) | tag) : "memory");
}
DI uint32_t ld32(const uint32_t* p) {
  uint32_t v;
  asm volatile("ld.relaxed.gpu.global.b32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI uint4 ld32x4(const uint32_t* p) {
  uint4 v;
  asm volatile("ld.relaxed.gpu.global.v4.b32 {%0, %1, %2, %3}, [%4];" : "=r"(v.x), "=r"(v.y), "=r"(v.z), "=r"(v.w) : "l"(p) : "memory");
  return v;
}
// (the tag's bits read as zeros, so a value does not depend on the launch)
template <int N, class F>
DI void tag_poll(F at, uint32_t tag, float (&o)[N], uint32_t who, bool watch) {
  uint32_t v[N];
  if (WATCH) {
    if (watch) while ((ld32(at(0)) ^ tag) & 255u) __nanosleep(Q4K_NAP);
    __syncwarp(who);
  }
#pragma unroll
  for (int i = 0; i < N; i++) v[i] = ~tag;
  for (;;) {
#pragma unroll
    for (int i = 0; i < N; i++)
      if (!Q4K_MISS || ((v[i] ^ tag) & 255u)) v[i] = ld32(at(i));
    uint32_t bad = 0;
#pragma unroll
    for (int i = 0; i < N; i++) bad |= v[i] ^ tag;
    if (!(bad & 255u)) break;
    __nanosleep(Q4K_NAP);
  }
#pragma unroll
  for (int i = 0; i < N; i++) o[i] = __uint_as_float(v[i] & ~255u);
}
template <int N, class F>  // N groups of 4 consecutive words (16-byte aligned)
DI void tag_poll4(F at, uint32_t tag, float (&o)[4 * N], uint32_t who, bool watch) {
  uint4 v[N];
  if (WATCH) {
    if (watch) while ((ld32(at(0)) ^ tag) & 255u) __nanosleep(Q4K_NAP);
    __syncwarp(who);
  }
#pragma unroll
  for (int i = 0; i < N; i++) v[i].x = ~tag;
  for (;;) {
#pragma unroll
    for (int i = 0; i < N; i++)
      if (!Q4K_MISS || (((v[i].x ^ tag) | (v[i].y ^ tag) | (v[i].z ^ tag) | (v[i].w ^ tag)) & 255u)) v[i] = ld32x4(at(i));
    uint32_t bad = 0;
#pragma unroll
    for (int i = 0; i < N; i++) bad |= (v[i].x ^ tag) | (v[i].y ^ tag) | (v[i].z ^ tag) | (v[i].w ^ tag);
    if (!(bad & 255u)) break;
    __nanosleep(Q4K_NAP);
  }
#pragma unroll
  for (int i = 0; i < N; i++)
    o[4 * i] = __uint_as_float(v[i].x & ~255u), o[4 * i + 1] = __uint_as_float(v[i].y & ~255u), o[4 * i + 2] = __uint_as_float(v[i].z & ~255u), o[4 * i + 3] = __uint_as_float(v[i].w & ~255u);
}
DI uint32_t ld_relaxed(const uint32_t* p) {
  uint32_t v;
  asm volatile("ld.relaxed.gpu.global.u32 %0, [%1];" : "=r"(v) : "l"(p) : "memory");
  return v;
}
DI void red_inc(uint32_t* p) { asm volatile("red.relaxed.gpu.global.add.u32 [%0], 1;" ::"l"(p) : "memory"); }

// -DQ4K_PROF: global timer (ns) of thread 0 of every CTA at numbered points, [CTA][16]
#ifdef Q4K_PROF
DI void stamp(uint32_t* count, int i) {
  unsigned long long t;
  asm volatile("mov.u64 %0, %%globaltimer;" : "=l"(t) :: "memory");
  reinterpret_cast<unsigned long long*>(count + 8)[blockIdx.x * 16 + i] = t;
}
#define STAMP(cond, i) if (cond) stamp(a.count, i)
#else
#define STAMP(cond, i)
#endif

DI float f(bf16 x) { return __bfloat162float(x); }
DI float rb(float x) { return __bfloat162float(__float2bfloat16(x)); }  // rounded to bf16
DI float tanh_(float x) { float r; asm("tanh.approx.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float rsqrt_(float x) { float r; asm("rsqrt.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float rcp_(float x) { float r; asm("rcp.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float exp2_(float x) { float r; asm("ex2.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float log2_(float x) { float r; asm("lg2.approx.ftz.f32 %0, %1;" : "=f"(r) : "f"(x)); return r; }
DI float sigm(float x) { return 0.5f + 0.5f * tanh_(0.5f * x); }
DI float warp_sum(float v) {
#pragma unroll
  for (int o = 16; o; o >>= 1) v += __shfl_xor_sync(~0u, v, o);
  return v;
}
struct V8 { bf16 v[8]; };
DI V8 ld8(const bf16* p) { const uint4 u = *reinterpret_cast<const uint4*>(p); return *reinterpret_cast<const V8*>(&u); }
DI void st8(bf16* p, const V8& v) { *reinterpret_cast<uint4*>(p) = *reinterpret_cast<const uint4*>(&v); }
}  // namespace q4
