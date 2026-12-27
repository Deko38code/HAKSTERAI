"""W4A16 NVFP4 GEMMs of the drafter's shapes at M = 16 rows: each flashinfer backend's time (weights rotated past the L2)."""
import os
CUDA = "/opt/venv/lib/python3.12/site-packages/nvidia/cu13"
os.environ.update(CUDA_HOME=CUDA, PATH=f"{CUDA}/bin:/opt/venv/bin:" + os.environ["PATH"], LIBRARY_PATH=f"{CUDA}/lib")
import torch, flashinfer
from flashinfer.gemm import mm_bf16_fp4, prepare_bf16_fp4_weights

torch.manual_seed(0)
dev = "cuda"
SHAPES = {"qkv": (6144, 6656), "o": (6656, 4096), "gate_up": (39936, 6656), "down": (6656, 19968), "fc": (6656, 33280), "kv": (2048, 6656)}
BACKENDS = ["cute-dsl", "blackwell-tiled", "blackwell-native"]
M = 16
for name, (n, k) in SHAPES.items():
    by = n * k * 9 / 16
    copies = max(1, int(400e6 // by))
    w = (torch.randn(n, k, device=dev) * 0.02).bfloat16()
    gs = (448 * 6 / w.float().abs().max()).reshape(1)
    q, sf = flashinfer.nvfp4_quantize(w, gs, sfLayout=flashinfer.SfLayout.layout_128x4, do_shuffle=False)
    alpha = (1.0 / gs).float().reshape(1)
    a = torch.randn(M, k, device=dev).bfloat16()
    ref = None
    line = f"{name:8s} N={n:6d} K={k:6d} {by / 1e6:6.1f} MB:"
    for be in BACKENDS:
        try:
            ws = [prepare_bf16_fp4_weights(q.clone(), sf.clone(), alpha, backend=be) for _ in range(copies)]
            out = mm_bf16_fp4(a, *ws[0], backend=be)
            torch.cuda.synchronize()
            if ref is None: ref = out.float()
            err = ((out.float() - ref).norm() / ref.norm()).item()
            R = 4 * copies
            s = torch.cuda.Stream()
            with torch.cuda.stream(s):
                for i in range(copies): mm_bf16_fp4(a, *ws[i], backend=be)
                torch.cuda.synchronize()
                g = torch.cuda.CUDAGraph()
                with torch.cuda.graph(g, stream=s):
                    for i in range(R): mm_bf16_fp4(a, *ws[i % copies], backend=be)
            g.replay(); torch.cuda.synchronize()
            e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
            e0.record(); g.replay(); e1.record(); torch.cuda.synchronize()
            us = e0.elapsed_time(e1) * 1e3 / R
            line += f"  {be} {us:6.1f} us ({by / us / 1e6:4.2f} TB/s, err {err:.1e})"
            del ws, g
        except Exception as ex:  # noqa: BLE001
            line += f"  {be} FAIL {type(ex).__name__}: {str(ex)[:80]}"
        torch.cuda.empty_cache()
    print(line, flush=True)
