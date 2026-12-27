// L40S (sm_89) megakernel, stage A: the weight-streaming GEMV core and its ceiling.
//
// A decode step multiplies every weight matrix by at most 8 token rows, so the
// step is bound by how fast the weights stream out of memory, not by compute.
// This core is written for Ada, which has no TMA, mbarriers or 4-bit MMAs:
//   * weights are stored offline in "fragment order": for every 16x16 tile, the
//     32 lanes of a warp find their mma.sync A operand as one contiguous 16-byte
//     vector, so a warp's MMA is a single coalesced 512-byte read with no
//     shared-memory staging;
//   * the activations (K x 8 tokens) are stored the same way as the B operand;
//   * one mma.sync.m16n8k16 (bf16 -> fp32) per tile: N = 8 is exactly the 8
//     token rows (1 target + 7 drafts);
//   * work items are (16-row tile, K segment), so every warp on every SM has a
//     stream of its own whatever the matrix shape.
//
// Modes: per-op launches, one persistent launch walking the whole op list
// ("megakernel walk"), and a read-only walk (the streaming ceiling).
//
//   nvcc -O3 -arch=sm_89 -o mk_gemv mk_gemv.cu
//   ./mk_gemv shapes.txt [grid_blocks] [warps_per_block] [unroll]
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#include <cuda_runtime.h>

struct Op {
  uint64_t w_off;   // into the weight arena, in uint4 (16-byte) units
  uint64_t x_off;   // into the operand arena, in uint2 (8-byte) units
  uint64_t y_off;   // into the output arena, in floats
  uint32_t m16;     // 16-row tiles
  uint32_t k16;     // 16-column chunks
  uint32_t seg;     // chunks per work item
  uint32_t nseg;    // segments per tile
};

__device__ __forceinline__ void mma_bf16(float (&d)[4], const uint4& a, const uint2& b) {
  asm volatile(
      "mma.sync.aligned.m16n8k16.row.col.f32.bf16.bf16.f32 "
      "{%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};\n"
      : "+f"(d[0]), "+f"(d[1]), "+f"(d[2]), "+f"(d[3])
      : "r"(a.x), "r"(a.y), "r"(a.z), "r"(a.w), "r"(b.x), "r"(b.y));
}

// One work item: tile `tile`, chunks [c0, c0 + n) of op `o`. mode 0: MMA, 1: read only.
template <int U>
__device__ __forceinline__ void run_item(const uint4* W, const uint2* X, float* Y, const Op& o,
                                         uint32_t tile, uint32_t c0, uint32_t n, int lane, int mode) {
  const uint4* a = W + o.w_off + ((uint64_t)tile * o.k16 + c0) * 32 + lane;
  const uint2* b = X + o.x_off + (uint64_t)c0 * 32 + lane;
  float d[4] = {0.f, 0.f, 0.f, 0.f};
  uint32_t acc = 0;
  for (uint32_t c = 0; c < n; c += U) {
    uint4 av[U];
    uint2 bv[U];
#pragma unroll
    for (int u = 0; u < U; ++u) av[u] = a[(c + u) * 32];  // U reads in flight per lane
#pragma unroll
    for (int u = 0; u < U; ++u) bv[u] = b[(c + u) * 32];
    if (mode == 0) {
#pragma unroll
      for (int u = 0; u < U; ++u) mma_bf16(d, av[u], bv[u]);
    } else {
#pragma unroll
      for (int u = 0; u < U; ++u) acc ^= av[u].x ^ av[u].y ^ av[u].z ^ av[u].w ^ bv[u].x;
    }
  }
  if (mode != 0) d[0] = (float)(acc & 1);
  // D fragment: rows g and g + 8, columns 2t and 2t + 1
  const int g = lane >> 2, t = lane & 3;
  float* y = Y + o.y_off + (uint64_t)tile * 16 * 8;
  atomicAdd(y + g * 8 + 2 * t, d[0]);
  atomicAdd(y + g * 8 + 2 * t + 1, d[1]);
  atomicAdd(y + (g + 8) * 8 + 2 * t, d[2]);
  atomicAdd(y + (g + 8) * 8 + 2 * t + 1, d[3]);
}

// One launch walks ops [first, first + count): the persistent form.
template <int U>
__global__ void mk_walk(const uint4* W, const uint2* X, float* Y, const Op* ops, int first, int count,
                        int warps, int mode) {
  const int lane = threadIdx.x & 31;
  const uint32_t gw = blockIdx.x * warps + (threadIdx.x >> 5);
  const uint32_t total = gridDim.x * warps;
  for (int i = first; i < first + count; ++i) {
    const Op o = ops[i];
    const uint32_t items = o.m16 * o.nseg;
    for (uint32_t it = gw; it < items; it += total) {
      const uint32_t tile = it / o.nseg, s = it % o.nseg;
      const uint32_t c0 = s * o.seg;
      run_item<U>(W, X, Y, o, tile, c0, min(o.seg, o.k16 - c0), lane, mode);
    }
  }
}

// ---------------------------------------------------------------- host
static uint16_t to_bf16(float f) {
  uint32_t u;
  memcpy(&u, &f, 4);
  u += 0x7fff + ((u >> 16) & 1);  // round to nearest even
  return (uint16_t)(u >> 16);
}
static float from_bf16(uint16_t h) {
  uint32_t u = (uint32_t)h << 16;
  float f;
  memcpy(&f, &u, 4);
  return f;
}
// Fragment order of a row-major [M][K] bf16 matrix: [tile][chunk][lane] x 8 values.
static void frag_w(const std::vector<uint16_t>& w, int M, int K, std::vector<uint16_t>& out) {
  out.resize((size_t)M * K);
  size_t p = 0;
  for (int tile = 0; tile < M / 16; ++tile)
    for (int c = 0; c < K / 16; ++c)
      for (int lane = 0; lane < 32; ++lane) {
        const int g = lane >> 2, t = lane & 3, r0 = tile * 16, k0 = c * 16;
        const int rows[4] = {g, g + 8, g, g + 8}, cols[4] = {2 * t, 2 * t, 2 * t + 8, 2 * t + 8};
        for (int q = 0; q < 4; ++q) {
          out[p++] = w[(size_t)(r0 + rows[q]) * K + k0 + cols[q]];
          out[p++] = w[(size_t)(r0 + rows[q]) * K + k0 + cols[q] + 1];
        }
      }
}
// Fragment order of [K][8] activations: [chunk][lane] x 4 values.
static void frag_x(const std::vector<uint16_t>& x, int K, std::vector<uint16_t>& out) {
  out.resize((size_t)K * 8);
  size_t p = 0;
  for (int c = 0; c < K / 16; ++c)
    for (int lane = 0; lane < 32; ++lane) {
      const int g = lane >> 2, t = lane & 3, k0 = c * 16;
      const int ks[4] = {2 * t, 2 * t + 1, 2 * t + 8, 2 * t + 9};
      for (int q = 0; q < 4; ++q) out[p++] = x[(size_t)(k0 + ks[q]) * 8 + g];
    }
}

#define CK(x)                                                                    \
  do {                                                                           \
    cudaError_t e_ = (x);                                                        \
    if (e_ != cudaSuccess) {                                                     \
      fprintf(stderr, "CUDA error %s at %s:%d\n", cudaGetErrorString(e_), __FILE__, __LINE__); \
      exit(1);                                                                   \
    }                                                                            \
  } while (0)

template <int U>
static void launch(const uint4* W, const uint2* X, float* Y, const Op* ops, int first, int count, int grid,
                   int warps, int mode) {
  mk_walk<U><<<grid, warps * 32>>>(W, X, Y, ops, first, count, warps, mode);
}
static void launch_u(int U, const uint4* W, const uint2* X, float* Y, const Op* ops, int first, int count,
                     int grid, int warps, int mode) {
  if (U == 1) launch<1>(W, X, Y, ops, first, count, grid, warps, mode);
  else if (U == 2) launch<2>(W, X, Y, ops, first, count, grid, warps, mode);
  else if (U == 4) launch<4>(W, X, Y, ops, first, count, grid, warps, mode);
  else launch<8>(W, X, Y, ops, first, count, grid, warps, mode);
}

static bool selftest() {
  const int M = 48, K = 96;
  std::vector<uint16_t> w((size_t)M * K), x((size_t)K * 8), wf, xf;
  srand(7);
  for (auto& v : w) v = to_bf16((rand() % 2001 - 1000) / 500.0f);
  for (auto& v : x) v = to_bf16((rand() % 2001 - 1000) / 500.0f);
  frag_w(w, M, K, wf);
  frag_x(x, K, xf);
  uint4* dW; uint2* dX; float* dY; Op* dO;
  CK(cudaMalloc(&dW, wf.size() * 2)); CK(cudaMalloc(&dX, xf.size() * 2));
  CK(cudaMalloc(&dY, M * 8 * 4)); CK(cudaMalloc(&dO, sizeof(Op)));
  CK(cudaMemcpy(dW, wf.data(), wf.size() * 2, cudaMemcpyHostToDevice));
  CK(cudaMemcpy(dX, xf.data(), xf.size() * 2, cudaMemcpyHostToDevice));
  CK(cudaMemset(dY, 0, M * 8 * 4));
  Op o{0, 0, 0, (uint32_t)M / 16, (uint32_t)K / 16, 2, 3};  // 3 segments of 2 chunks a tile
  CK(cudaMemcpy(dO, &o, sizeof(Op), cudaMemcpyHostToDevice));
  launch_u(2, dW, dX, dY, dO, 0, 1, 3, 2, 0);
  CK(cudaDeviceSynchronize());
  std::vector<float> y(M * 8);
  CK(cudaMemcpy(y.data(), dY, M * 8 * 4, cudaMemcpyDeviceToHost));
  double worst = 0;
  for (int r = 0; r < M; ++r)
    for (int n = 0; n < 8; ++n) {
      double ref = 0;
      for (int k = 0; k < K; ++k) ref += (double)from_bf16(w[(size_t)r * K + k]) * from_bf16(x[(size_t)k * 8 + n]);
      worst = std::max(worst, std::fabs(ref - y[r * 8 + n]) / (std::fabs(ref) + 1.0));
    }
  printf("selftest: worst relative error %.3g -> %s\n", worst, worst < 1e-4 ? "PASS" : "FAIL");
  cudaFree(dW); cudaFree(dX); cudaFree(dY); cudaFree(dO);
  return worst < 1e-4;
}

int main(int argc, char** argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s shapes.txt [grid] [warps] [unroll]\n", argv[0]); return 2; }
  cudaDeviceProp prop;
  CK(cudaGetDeviceProperties(&prop, 0));
  const int sms = prop.multiProcessorCount;
  printf("gpu %s, %d SMs, sm_%d%d\n", prop.name, sms, prop.major, prop.minor);
  if (!selftest()) return 1;

  std::vector<std::pair<int, int>> shapes;
  FILE* f = fopen(argv[1], "r");
  if (!f) { perror("shapes"); return 2; }
  int M, K;
  while (fscanf(f, "%d %d", &M, &K) == 2) shapes.push_back({M, K});
  fclose(f);

  uint64_t wbytes = 0, ybytes = 0, xmax = 0;
  for (auto& s : shapes) {
    wbytes += (uint64_t)s.first * s.second * 2;
    ybytes += (uint64_t)s.first * 8 * 4;
    xmax = std::max<uint64_t>(xmax, (uint64_t)s.second * 16);
  }
  printf("%zu ops, weights %.3f GB\n", shapes.size(), wbytes / 1e9);
  uint4* dW; uint2* dX; float* dY; Op* dO;
  CK(cudaMalloc(&dW, wbytes)); CK(cudaMalloc(&dX, xmax)); CK(cudaMalloc(&dY, ybytes));
  CK(cudaMalloc(&dO, sizeof(Op) * shapes.size()));
  CK(cudaMemset(dW, 0x3c, wbytes)); CK(cudaMemset(dX, 0x3c, xmax)); CK(cudaMemset(dY, 0, ybytes));

  std::vector<int> grids = argc > 2 ? std::vector<int>{atoi(argv[2])} : std::vector<int>{sms, 2 * sms, 4 * sms};
  std::vector<int> warpss = argc > 3 ? std::vector<int>{atoi(argv[3])} : std::vector<int>{4, 8, 16};
  std::vector<int> unrolls = argc > 4 ? std::vector<int>{atoi(argv[4])} : std::vector<int>{2, 4, 8};

  for (int grid : grids)
    for (int warps : warpss)
      for (int U : unrolls) {
        const uint32_t total = grid * warps;
        std::vector<Op> ops;
        uint64_t wo = 0, yo = 0;
        for (auto& s : shapes) {
          Op o{};
          o.w_off = wo / 16; o.x_off = 0; o.y_off = yo / 4;
          o.m16 = s.first / 16; o.k16 = s.second / 16;
          // about two work items per warp, in whole unroll groups, at most 64 chunks (32 KB) each
          uint64_t seg = (uint64_t)o.m16 * o.k16 / (2ull * total);
          seg = std::max<uint64_t>(U, std::min<uint64_t>(64, seg / U * U));
          o.seg = (uint32_t)std::min<uint64_t>(seg, o.k16);
          o.nseg = (o.k16 + o.seg - 1) / o.seg;
          ops.push_back(o);
          wo += (uint64_t)s.first * s.second * 2; yo += (uint64_t)s.first * 8 * 4;
        }
        CK(cudaMemcpy(dO, ops.data(), sizeof(Op) * ops.size(), cudaMemcpyHostToDevice));
        const int n = (int)ops.size();
        for (int variant = 0; variant < 3; ++variant) {  // 0 per-op launches, 1 one walk, 2 read-only walk
          std::vector<double> ts;
          for (int rep = 0; rep < 12; ++rep) {
            CK(cudaDeviceSynchronize());
            auto t0 = std::chrono::steady_clock::now();
            if (variant == 0)
              for (int i = 0; i < n; ++i) launch_u(U, dW, dX, dY, dO, i, 1, grid, warps, 0);
            else
              launch_u(U, dW, dX, dY, dO, 0, n, grid, warps, variant == 1 ? 0 : 1);
            CK(cudaDeviceSynchronize());
            ts.push_back(std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count());
          }
          std::sort(ts.begin() + 2, ts.end());
          const double med = ts[2 + (ts.size() - 2) / 2];
          printf("grid %4d warps %2d unroll %d  %-18s %7.3f ms  %6.1f GB/s\n", grid, warps, U,
                 variant == 0 ? "per-op launches" : variant == 1 ? "megakernel walk" : "read-only walk", med,
                 wbytes / 1e9 / (med / 1e3));
          fflush(stdout);
        }
      }
  return 0;
}
