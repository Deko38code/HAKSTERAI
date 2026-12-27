#!/usr/bin/env python3
"""Stage B harness: the MLP blocks of every layer of Qwen3.5-4B in one persistent launch (mk_chain.cu), checked
against a reference and timed against what vLLM's layers do today (PyTorch ops in a CUDA graph).

    python mk_chain.py <model dir> [--layers 32]
"""
import argparse
import glob
import json
import os
import statistics as st
import time

import cupy as cp
import torch
import torch.nn.functional as F
from safetensors import safe_open

HERE = os.path.dirname(os.path.abspath(__file__))
T = 8
EPS = 1e-6


def frag_index(device):
    """For a 16x16 tile [row][col], the 256 values in mma.sync A-fragment order: [lane][4 registers][2]."""
    idx = []
    for lane in range(32):
        g, t = lane >> 2, lane & 3
        for row, col in ((g, 2 * t), (g + 8, 2 * t), (g, 2 * t + 8), (g + 8, 2 * t + 8)):
            idx += [row * 16 + col, row * 16 + col + 1]
    return torch.tensor(idx, device=device)


def to_frag(w: torch.Tensor, idx: torch.Tensor) -> torch.Tensor:
    """[M][K] bf16 -> [M/16][K/16][256] int16 in fragment order."""
    M, K = w.shape
    x = w.view(torch.int16).reshape(M // 16, 16, K // 16, 16).permute(0, 2, 1, 3).reshape(M // 16, K // 16, 256)
    return x[:, :, idx].contiguous()


def bf16(x: torch.Tensor) -> torch.Tensor:
    return x.to(torch.bfloat16)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("model")
    ap.add_argument("--layers", type=int, default=32)
    ap.add_argument("--reps", type=int, default=30)
    args = ap.parse_args()
    dev = torch.device("cuda")
    print("gpu", torch.cuda.get_device_name(0), "SMs", torch.cuda.get_device_properties(0).multi_processor_count)

    # ---- weights: the MLP and the norm before it, of every layer
    want = {}
    for f in sorted(glob.glob(os.path.join(args.model, "*.safetensors"))):
        with safe_open(f, "pt") as s:
            for k in s.keys():
                if ".layers." in k and ".visual." not in k and not k.startswith("mtp") and (
                        ".mlp." in k or "post_attention_layernorm" in k):
                    want[k] = s.get_tensor(k).to(dev)
    L = args.layers
    pre = "model.language_model.layers."
    Wg = [want[f"{pre}{i}.mlp.gate_proj.weight"] for i in range(L)]
    Wu = [want[f"{pre}{i}.mlp.up_proj.weight"] for i in range(L)]
    Wd = [want[f"{pre}{i}.mlp.down_proj.weight"] for i in range(L)]
    Nw = [want[f"{pre}{i}.post_attention_layernorm.weight"].float().contiguous() for i in range(L)]
    I, H = Wg[0].shape
    gb = sum(w.numel() * 2 for w in Wg + Wu + Wd) / 1e9
    print(f"{L} layers, H {H}, I {I}, MLP weights {gb:.2f} GB")

    idx = frag_index(dev)
    WgF = [to_frag(w, idx) for w in Wg]
    WuF = [to_frag(w, idx) for w in Wu]
    WdF = [to_frag(w, idx) for w in Wd]

    torch.manual_seed(0)
    x0 = torch.randn(H, T, device=dev, dtype=torch.float32)

    # ---- reference: the same rounding points as the kernel (bf16 operands, wide accumulation), in float64
    def reference(x):
        x = x.double()
        for i in range(L):
            h = bf16((x * torch.rsqrt((x * x).mean(0, keepdim=True) + EPS) * Nw[i].double()[:, None]).float()).double()
            g = Wg[i].double() @ h
            u = Wu[i].double() @ h
            a = bf16((g / (1 + torch.exp(-g)) * u).float()).double()
            x = x + Wd[i].double() @ a
        return x

    # ---- what vLLM's layers do: bf16 PyTorch ops, token-major
    def torch_chain(x):
        for i in range(L):
            xf = x.float()
            h = (xf * torch.rsqrt(xf.pow(2).mean(-1, keepdim=True) + EPS)).to(torch.bfloat16) * Nw_bf[i]
            a = F.silu(F.linear(h, Wg[i])) * F.linear(h, Wu[i])
            x = x + F.linear(a, Wd[i])
        return x

    Nw_bf = [w.to(torch.bfloat16) for w in Nw]

    def bench(fn, n):
        for _ in range(5):
            fn()
        torch.cuda.synchronize()
        ts = []
        for _ in range(n):
            t = time.perf_counter(); fn(); torch.cuda.synchronize(); ts.append((time.perf_counter() - t) * 1e3)
        return st.median(ts), min(ts)

    with torch.inference_mode():
        ref = reference(x0)
        results = {}
        for rows in (1, 8):
            xt = x0.t()[:rows].contiguous().to(torch.bfloat16)
            out = [None]

            def step():
                out[0] = torch_chain(xt)

            step(); torch.cuda.synchronize()
            g = torch.cuda.CUDAGraph()
            with torch.cuda.graph(g):
                step()
            med, best = bench(g.replay, args.reps)
            results[f"torch graph, {rows} rows"] = med
            print(f"torch CUDA graph, {rows} token rows: {med:7.3f} ms (best {best:.3f})  {gb / (med / 1e3):6.0f} GB/s")
        tref = torch_chain(x0.t().contiguous().to(torch.bfloat16)).float().t()
        rel = lambda a, b: float((a.double() - b).abs().max() / b.abs().max())
        print(f"torch bf16 chain vs reference: max error {rel(tref, ref):.3e} of the largest value")

    # ---- the megakernel
    src = open(os.path.join(HERE, "mk_chain.cu")).read()
    mod = cp.RawModule(code=src, options=("-std=c++17",))
    kern = mod.get_function("mk_mlp_chain")
    ptrs = torch.tensor([[WgF[i].data_ptr(), WuF[i].data_ptr(), WdF[i].data_ptr(), Nw[i].data_ptr()] for i in range(L)],
                        dtype=torch.int64, device=dev)
    sms = torch.cuda.get_device_properties(0).multi_processor_count
    best_cfg = None
    for grid in (sms, 2 * sms, 4 * sms):
        for warps in (4, 8, 16):
            total = grid * warps
            if total < H // 16:
                continue
            for S in sorted({max(1, round(total / (H // 16) * m)) for m in (0.5, 1, 2)}):
                if S > 64:
                    continue
                X = torch.empty(H, T, device=dev, dtype=torch.float32)
                Bx = torch.zeros(H // 16, 32, 2, device=dev, dtype=torch.int32)
                Ht = torch.zeros(T, I, device=dev, dtype=torch.int16)
                P = torch.zeros(S, H, T, device=dev, dtype=torch.float32)
                ssq = torch.zeros(H // 16, T, device=dev, dtype=torch.float32)
                cnt = torch.zeros(L + 1, 4, device=dev, dtype=torch.int32)
                args_k = (cp.asarray(ptrs), cp.int32(L), cp.int32(H), cp.int32(I), cp.int32(S), cp.int32(warps),
                          cp.asarray(X), cp.asarray(Bx), cp.asarray(Ht), cp.asarray(P), cp.asarray(ssq),
                          cp.asarray(cnt), cp.float32(EPS))

                def run():
                    X.copy_(x0); cnt.zero_()
                    kern((grid,), (warps * 32,), args_k)

                run(); torch.cuda.synchronize()
                err = rel(X, ref)
                med, best = bench(run, args.reps)
                print(f"megakernel grid {grid:4d} warps {warps:2d} S {S:2d}: {med:7.3f} ms (best {best:.3f})  "
                      f"{gb / (med / 1e3):6.0f} GB/s  max error {err:.3e}", flush=True)
                if err < 1e-3 and (best_cfg is None or med < best_cfg[0]):
                    best_cfg = (med, grid, warps, S, err)
    print("best megakernel:", best_cfg)
    print("torch:", json.dumps(results))


if __name__ == "__main__":
    main()
