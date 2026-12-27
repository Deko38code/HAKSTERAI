"""The same ops through torch (what vLLM's layers call): F.linear on bf16 weights with 1 and 8 token rows,
eager and as one CUDA graph, so the kernels run back to back with no Python between them."""
import statistics as st
import sys
import time

import torch
import torch.nn.functional as F

shapes = [tuple(map(int, l.split())) for l in open(sys.argv[1]) if l.strip()]
dev = "cuda"
ws = [torch.full((m, k), 0.0115, device=dev, dtype=torch.bfloat16) for m, k in shapes]
gb = sum(m * k * 2 for m, k in shapes) / 1e9
print(f"torch {torch.__version__}, {len(ws)} ops, {gb:.3f} GB")


def bench(fn, n=12):
    for _ in range(3):
        fn()
    torch.cuda.synchronize()
    ts = []
    for _ in range(n):
        t = time.perf_counter(); fn(); torch.cuda.synchronize(); ts.append((time.perf_counter() - t) * 1e3)
    return st.median(ts)


with torch.inference_mode():
    for rows in (1, 8):
        xs = {k: torch.full((rows, k), 0.0115, device=dev, dtype=torch.bfloat16) for k in {k for _, k in shapes}}
        outs = [None] * len(ws)

        def step():
            for i, w in enumerate(ws):
                outs[i] = F.linear(xs[w.shape[1]], w)

        t = bench(step)
        print(f"rows {rows}  torch eager            {t:7.3f} ms  {gb / (t / 1e3):6.1f} GB/s")
        step(); torch.cuda.synchronize()
        g = torch.cuda.CUDAGraph()
        with torch.cuda.graph(g):
            step()
        t = bench(g.replay)
        print(f"rows {rows}  torch CUDA graph       {t:7.3f} ms  {gb / (t / 1e3):6.1f} GB/s")
