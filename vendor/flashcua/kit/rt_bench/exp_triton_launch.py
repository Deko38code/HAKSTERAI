"""Microbenchmark: host-side cost of launching the FLA prefill kernels."""
import cProfile
import pstats
import time

import torch

from vllm.third_party.flash_linear_attention.ops.chunk import chunk_gated_delta_rule_fwd

T, H, K, V = 64, 16, 128, 128
dev = "cuda"
q = torch.randn(1, T, H, K, device=dev, dtype=torch.bfloat16)
k = torch.nn.functional.normalize(torch.randn(1, T, H, K, device=dev), dim=-1).to(torch.bfloat16)
v = torch.randn(1, T, H, V, device=dev, dtype=torch.bfloat16)
g = torch.nn.functional.logsigmoid(torch.rand(1, T, H, device=dev)).float()
beta = torch.rand(1, T, H, device=dev).to(torch.bfloat16)
h0 = torch.zeros(1, H, V, K, device=dev, dtype=torch.float32)
cu = torch.tensor([0, T], device=dev, dtype=torch.int32)
ci = torch.tensor([[0, 0]], device=dev, dtype=torch.int32)
co = torch.tensor([0, 1], device=dev, dtype=torch.int32)


def run():
    chunk_gated_delta_rule_fwd(q=q, k=k, v=v, g=g, beta=beta, scale=K**-0.5, initial_state=h0,
                               output_final_state=True, cu_seqlens=cu, chunk_indices=ci, chunk_offsets=co)


for _ in range(20):
    run()
torch.cuda.synchronize()
N = 300
t = time.perf_counter()
for _ in range(N):
    run()
dt = (time.perf_counter() - t) / N
torch.cuda.synchronize()
print(f"host time per chunk_gated_delta_rule_fwd (6 kernels): {dt * 1e6:.0f} us")
pr = cProfile.Profile()
pr.enable()
for _ in range(N):
    run()
pr.disable()
torch.cuda.synchronize()
pstats.Stats(pr).sort_stats("tottime").print_stats(18)
