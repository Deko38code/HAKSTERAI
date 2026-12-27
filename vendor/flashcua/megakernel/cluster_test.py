"""How many CTAs of a persistent kernel are resident at once on this GPU, one per SM (large smem), launched plain and
as clusters of 2 (as PEAR's megakernel)."""
import cupy as cp, torch
SRC = r'''
extern "C" __global__ void %s plain_or_cluster(int* arrived, int* seen, int n, long long spins) {
  extern __shared__ unsigned char sm[];
  if (threadIdx.x == 0) {
    sm[0] = 1;
    atomicAdd(arrived, 1);
    int best = 0;
    for (long long i = 0; i < spins; ++i) {
      int v = *(volatile int*)arrived;
      if (v > best) best = v;
      if (v >= n) break;
    }
    seen[blockIdx.x] = best;
  }
}
'''
props = torch.cuda.get_device_properties(0)
print("gpu", props.name, "SMs", props.multi_processor_count, flush=True)
for tag, attr in (("plain", ""), ("cluster2", "__cluster_dims__(2, 1, 1)")):
    k = cp.RawModule(code=SRC % attr, options=("-std=c++17",)).get_function("plain_or_cluster")
    k.max_dynamic_shared_size_bytes = 223232
    for n in (136, 140, 144, 146, 148, 150, 152):
        arrived = cp.zeros(1, dtype=cp.int32); seen = cp.zeros(n, dtype=cp.int32)
        k((n,), (512,), (arrived, seen, cp.int32(n), cp.int64(300_000_000)), shared_mem=223232)
        cp.cuda.Stream.null.synchronize()
        s = cp.asnumpy(seen)
        print(f"{tag:9s} grid {n}: CTAs that saw all {n} resident together: {(s >= n).sum()}, max seen {s.max()}, min seen {s.min()}", flush=True)
