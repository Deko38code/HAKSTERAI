#!/usr/bin/env python3
"""Standalone benchmark of the Qwen3.5 vision tower on one full-HD frame.

Builds vLLM's own `Qwen3_VisionTransformer` (no engine, no LLM weights),
loads the checkpoint's vision weights, and times one 1920x1088 screenshot
(8,160 patches -> 2,040 tokens) under different execution options. Every
variant's output is compared with the reference (default backend, eager).

    python venc_bench.py --out runs/venc/result.json [--only eager,graph,...]
"""

import argparse
import glob
import json
import os
import statistics as st
import sys
import time
import traceback
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

MODEL_GLOB = os.path.expanduser(
    "~/.cache/huggingface/hub/models--Qwen--Qwen3.5-4B/snapshots/*/"
)
FRAME = os.getenv("RT_FRAME", str(Path(__file__).resolve().parents[2] / "episode/frame_00015.png"))
RESULTS: dict = {"variants": {}, "notes": {}}


def sync():
    if torch.cuda.is_available():
        torch.cuda.synchronize()


def timeit(fn, warmup=5, iters=25):
    for _ in range(warmup):
        fn()
    sync()
    ts = []
    for _ in range(iters):
        t = time.perf_counter()
        fn()
        sync()
        ts.append((time.perf_counter() - t) * 1e3)
    return {"median_ms": st.median(ts), "min_ms": min(ts), "p90_ms": sorted(ts)[int(0.9 * len(ts))]}


def compare(ref: torch.Tensor, out: torch.Tensor) -> dict:
    r, o = ref.float(), out.float()
    return {
        "bit_identical": bool(torch.equal(ref, out)),
        "max_abs_diff": float((r - o).abs().max()),
        "mean_abs_diff": float((r - o).abs().mean()),
        "ref_mean_abs": float(r.abs().mean()),
        "min_token_cosine": float(F.cosine_similarity(r, o, dim=-1).min()),
    }


def build(model_dir: str, backend: str | None, device: str, dtype=torch.bfloat16):
    """Construct the tower with a forced attention backend and load weights."""
    from safetensors import safe_open
    from transformers import AutoConfig

    import vllm.model_executor.layers.attention.mm_encoder_attention as mmattn
    import vllm.model_executor.models.qwen3_vl as q3
    import vllm.model_executor.models.vision as vision
    from vllm.v1.attention.backends.registry import AttentionBackendEnum

    # No engine here: stand in for the single-GPU tensor-parallel group.
    import types

    import vllm.distributed.parallel_state as ps

    if ps._TP is None:
        ps.get_tp_group = lambda: types.SimpleNamespace(world_size=1, rank_in_group=0)
    if backend is not None:
        forced = AttentionBackendEnum[backend]

        def _forced(head_size, dtype):
            return vision._get_vit_attn_backend(head_size, dtype, attn_backend_override=forced)

        mmattn.get_vit_attn_backend = _forced
        q3.get_vit_attn_backend = _forced
    cfg = AutoConfig.from_pretrained(model_dir).vision_config
    old = torch.get_default_dtype()
    torch.set_default_dtype(torch.float32)
    from vllm.config import VllmConfig, set_current_vllm_config

    with set_current_vllm_config(VllmConfig()):
        tower = q3.Qwen3_VisionTransformer(cfg)
    torch.set_default_dtype(old)
    idx = json.load(open(os.path.join(model_dir, "model.safetensors.index.json")))["weight_map"]
    weights = []
    for shard in sorted({v for k, v in idx.items() if ".visual." in k}):
        with safe_open(os.path.join(model_dir, shard), "pt") as f:
            for k in f.keys():
                if ".visual." in k:
                    weights.append((k.split(".visual.", 1)[1], f.get_tensor(k)))
    loaded = tower.load_weights(weights)
    missing = {n for n, _ in tower.named_parameters()} - set(loaded)
    assert not missing, f"missing weights: {sorted(missing)[:5]}"
    return tower.to(device=device, dtype=dtype).eval(), cfg


def frame_inputs(model_dir: str, frame: str):
    from PIL import Image
    from transformers import AutoImageProcessor

    proc = AutoImageProcessor.from_pretrained(model_dir)
    out = proc(images=[Image.open(frame).convert("RGB")], return_tensors="pt")
    return out["pixel_values"], out["image_grid_thw"].tolist()


def variant(name):
    def deco(fn):
        fn._variant = name
        return fn
    return deco


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--only", default="")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--frame", default=FRAME)
    ap.add_argument("--iters", type=int, default=25)
    args = ap.parse_args()
    only = set(filter(None, args.only.split(",")))
    want = lambda n: not only or n in only
    model_dir = sorted(glob.glob(MODEL_GLOB))[0]
    dev = args.device
    torch.backends.cuda.matmul.allow_tf32 = False

    px, grid = frame_inputs(model_dir, args.frame)
    RESULTS["notes"]["input"] = {"pixel_values": list(px.shape), "grid_thw": grid,
                                 "patches": px.shape[0], "tokens": px.shape[0] // 4}
    if dev == "cuda":
        RESULTS["notes"]["gpu"] = torch.cuda.get_device_name(0)
    print("input", RESULTS["notes"], flush=True)

    def record(name, timing, out=None, ref=None, **extra):
        r = dict(timing or {}, **extra)
        if out is not None and ref is not None:
            r["vs_reference"] = compare(ref, out)
        RESULTS["variants"][name] = r
        t = f"{r['median_ms']:7.2f} ms" if "median_ms" in r else "   n/a   "
        d = r.get("vs_reference", {})
        print(f"{name:34s} {t}  identical={d.get('bit_identical', '-')}  "
              f"maxdiff={d.get('max_abs_diff', float('nan')):.4g}  {extra if extra else ''}", flush=True)
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(RESULTS, indent=1))

    def attempt(name, fn):
        if not want(name):
            return
        try:
            fn()
        except BaseException as e:  # noqa: BLE001
            if isinstance(e, KeyboardInterrupt):
                raise
            record(name, None, error=f"{type(e).__name__}: {str(e)[:300]}")
            traceback.print_exc(limit=3)

    # ---------------------------------------------------------------- reference
    tower, cfg = build(model_dir, None, dev)
    x = px.to(dev)
    meta = tower.prepare_encoder_metadata(grid)
    RESULTS["notes"]["default_backend"] = str(tower.attn_backend)

    @torch.inference_mode()
    def fwd(t=tower, m=meta, inp=x):
        return t(inp, grid, encoder_metadata=m)

    ref = fwd().clone()
    record("eager_default", timeit(fwd, iters=args.iters), backend=str(tower.attn_backend))

    @torch.inference_mode()
    def fwd_nometa():
        return tower(x, grid)

    attempt("eager_default_rebuild_metadata",
            lambda: record("eager_default_rebuild_metadata", timeit(fwd_nometa, iters=args.iters), fwd_nometa(), ref))

    # ---------------------------------------------------------------- breakdown
    def breakdown():
        acc: dict[str, float] = {}
        handles = []

        def hook(label):
            def pre(m, i):
                sync(); m._t0 = time.perf_counter()
            def post(m, i, o):
                sync(); acc[label] = acc.get(label, 0.0) + (time.perf_counter() - m._t0) * 1e3
            return pre, post

        def add(mod, label):
            pre, post = hook(label)
            handles.append(mod.register_forward_pre_hook(pre))
            handles.append(mod.register_forward_hook(post))

        add(tower.patch_embed, "patch_embed (conv3d)")
        add(tower.merger, "merger")
        for b in tower.blocks:
            add(b.norm1, "layernorm"); add(b.norm2, "layernorm")
            add(b.attn.qkv, "attn.qkv linear")
            add(b.attn.attn, "attn core (QK^T, softmax, AV)")
            add(b.attn.proj, "attn.proj linear")
            add(b.attn.apply_rotary_emb, "rotary")
            add(b.mlp, "mlp (2 linears + act)")
        n = 5
        fwd(); acc.clear()
        t0 = time.perf_counter()
        for _ in range(n):
            fwd()
        sync(); total = (time.perf_counter() - t0) * 1e3 / n
        for h in handles:
            h.remove()
        parts = {k: v / n for k, v in sorted(acc.items(), key=lambda kv: -kv[1])}
        parts["other (reshapes, residual adds, pos embed)"] = total - sum(parts.values())
        record("breakdown_synced", {"median_ms": total}, parts_ms=parts)

    attempt("breakdown", breakdown)

    # ---------------------------------------------------------------- CUDA graph
    def graph_of(f, label, refout=ref):
        with torch.inference_mode():
            for _ in range(3):
                f()
            sync()
            g = torch.cuda.CUDAGraph()
            with torch.cuda.graph(g):
                out = f()
            g.replay(); sync()
            record(label, timeit(g.replay, iters=args.iters), out.clone(), refout)
        return g, out

    attempt("cudagraph_default", lambda: graph_of(fwd, "cudagraph_default"))

    # ---------------------------------------------------------------- backends
    towers = {}
    for be in ("FLASH_ATTN", "TORCH_SDPA", "TRITON_ATTN", "FLASHINFER"):
        def run(be=be):
            t, _ = build(model_dir, be, dev)
            m = t.prepare_encoder_metadata(grid)
            f = lambda: fwd(t, m)
            out = f().clone()
            record(f"eager_{be}", timeit(f, iters=args.iters), out, ref, backend=str(t.attn_backend))
            towers[be] = (t, m)
            graph_of(f, f"cudagraph_{be}")
        attempt(f"backend_{be}", run)

    # ---------------------------------------------------------------- patch embed as linear
    def patch_linear():
        w = tower.patch_embed.proj.weight
        wl, b = w.reshape(w.shape[0], -1), tower.patch_embed.proj.bias
        with torch.inference_mode():
            xin = x.to(tower.dtype)
            conv = lambda: tower.patch_embed(xin)
            lin = lambda: F.linear(xin, wl, b)
            a, c = conv(), lin()
            record("patch_embed_conv3d", timeit(conv, iters=args.iters))
            record("patch_embed_as_linear", timeit(lin, iters=args.iters), c, a)

    attempt("patch_linear", patch_linear)

    # ---------------------------------------------------------------- torch.compile
    for be in ("TORCH_SDPA", "default"):
        for mode in ("default", "max-autotune-no-cudagraphs"):
            name = f"compile_{be}_{mode}"
            def run(be=be, mode=mode, name=name):
                t, m = (tower, meta) if be == "default" else towers[be]
                ct = torch.compile(t, mode=mode, dynamic=False)
                f = lambda: fwd(ct, m)
                t0 = time.perf_counter(); out = f().clone(); sync()
                record(name, timeit(f, iters=args.iters), out, ref, compile_s=round(time.perf_counter() - t0, 1))
                graph_of(f, name + "+cudagraph")
            attempt(name, run)

    # ---------------------------------------------------------------- hardware ceilings
    def ceilings():
        L, H, D, I = px.shape[0], cfg.num_heads, cfg.hidden_size, cfg.intermediate_size
        dt = tower.dtype
        with torch.inference_mode():
            a = torch.randn(L, D, device=dev, dtype=dt); w1 = torch.randn(I, D, device=dev, dtype=dt)
            hbig = torch.randn(L, I, device=dev, dtype=dt); w2 = torch.randn(D, I, device=dev, dtype=dt)
            t = timeit(lambda: F.linear(a, w1), iters=40)["median_ms"]
            fl = 2 * L * D * I
            record("ceiling_gemm_1024x4096", {"median_ms": t}, tflops=round(fl / t / 1e9, 1))
            t = timeit(lambda: F.linear(hbig, w2), iters=40)["median_ms"]
            record("ceiling_gemm_4096x1024", {"median_ms": t}, tflops=round(fl / t / 1e9, 1))
            q = torch.randn(1, H, L, D // H, device=dev, dtype=dt)
            afl = 4 * H * L * L * (D // H)
            t = timeit(lambda: F.scaled_dot_product_attention(q, q, q), iters=20)["median_ms"]
            record("ceiling_sdpa_core", {"median_ms": t}, tflops=round(afl / t / 1e9, 1))
            qf = q.float()
            for label, fn in (
                ("explicit_bmm_bf16", lambda: torch.softmax(q @ q.transpose(-1, -2), -1) @ q),
            ):
                try:
                    t = timeit(fn, warmup=2, iters=8)["median_ms"]
                    record("ceiling_attn_" + label, {"median_ms": t}, tflops=round(afl / t / 1e9, 1))
                except BaseException as e:  # noqa: BLE001
                    record("ceiling_attn_" + label, None, error=str(e)[:200])
            del qf
            per_layer = 2 * L * D * 3 * D + 2 * L * D * D + 2 * fl + afl
            RESULTS["notes"]["flops"] = {
                "per_layer_linear": 2 * L * D * 3 * D + 2 * L * D * D + 2 * fl,
                "per_layer_attention": afl,
                "total_24_layers": 24 * per_layer,
            }

    attempt("ceilings", ceilings)
    Path(args.out).write_text(json.dumps(RESULTS, indent=1))
    print("wrote", args.out)


if __name__ == "__main__":
    sys.exit(main())
