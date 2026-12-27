"""Every kernel FlashInfer offers for the two NVFP4 MLP projections, timed at our prefill sizes. Prints MFU vs 13.5 PFLOPS."""
import json, os, sys, time, traceback
os.environ.setdefault("FLASHINFER_DISABLE_VERSION_CHECK", "1")
import torch
from flashinfer.gemm import gemm_base as G
from flashinfer.utils import get_compute_capability
torch.backends.cuda.matmul.allow_tf32 = True
dev = torch.device("cuda"); PEAK = 13.5e15
print(torch.cuda.get_device_name(), get_compute_capability(dev), flush=True)
major, minor = get_compute_capability(dev)
SHAPES = [("gate_up", 34816, 5120), ("down", 5120, 17408)]; MS = [2112, 2496]

def case(m, n, k):
    g = torch.Generator(dev).manual_seed(0)
    a = torch.randint(0, 256, (m, k // 2), dtype=torch.uint8, device=dev, generator=g)
    b = torch.randint(0, 256, (n, k // 2), dtype=torch.uint8, device=dev, generator=g)
    sf = lambda r: torch.full(((r + 127) // 128 * 128, (k // 16 + 3) // 4 * 4), 0x38, dtype=torch.uint8, device=dev)   # 1.0 in e4m3
    return a, b.T, sf(m), sf(n).T, torch.tensor([1e-3], device=dev)

def bench(fn, reps=24):
    for _ in range(3): fn()
    torch.cuda.synchronize(); best = []
    for _ in range(3):
        s, e = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
        s.record()
        for _ in range(reps): fn()
        e.record(); e.synchronize(); best.append(s.elapsed_time(e) / reps * 1e3)
    return min(best)

rows = []
def report(name, m, be, tac, us, n, k, ok):
    fl = 2 * m * n * k; rows.append(dict(shape=name, m=m, backend=be, tactic=repr(tac), us=us, mfu=fl / (us * 1e-6) / PEAK, same=ok))
    print(f"{name:8s} M={m:5d} {be:9s} {us:7.1f} us  {fl / (us * 1e-6) / 1e15:5.2f} PFLOPS {fl / (us * 1e-6) / PEAK * 100:5.1f}%  same={ok}  {tac}", flush=True)

for name, n, k in SHAPES:
    for m in MS:
        a, b, sa, sb, alpha = case(m, n, k); ref = None
        for be in ("cute-dsl", "cudnn", "trtllm", "cutlass", "cake"):
            try:
                out = torch.empty((m, n), device=dev, dtype=torch.bfloat16)
                f = lambda: G.mm_fp4(a, b, sa, sb, alpha, torch.bfloat16, out, backend=be)
                us = bench(f); torch.cuda.synchronize()
                if ref is None: ref = out.clone()
                d = ((out.float() - ref.float()).norm() / ref.float().norm()).item()
                report(name, m, be, "default", us, n, k, round(d, 5))
            except Exception as ex: print(f"{name} M={m} {be} default failed: {type(ex).__name__}: {str(ex)[:200]}", flush=True)
        # every variant of the cute-dsl kernel, and of the CUTLASS / TRT-LLM ones
        if m != 2496: continue
        out = torch.empty((m, n), device=dev, dtype=torch.bfloat16); ws = G._get_stream_cache_buf("mm_fp4_workspace", G.DEFAULT_WORKSPACE_SIZE, dev)
        inp = [a, b, sa, sb, alpha, torch.bfloat16, out, 16, True, ws]
        R = {"cute-dsl": lambda: G._cute_dsl_gemm_fp4_runner(major, minor, True, torch.bfloat16, True),
             "cutlass": lambda: G.get_cutlass_fp4_gemm_module(major, minor).cutlass_fp4_gemm_runner(),
             "trtllm": lambda: G.get_trtllm_gemm_module().trtllm_fp4_gemm_runner(False)}
        for be, mk in R.items():
            try:
                r = mk(); tacs = list(r.get_valid_tactics(inp, None)); t0 = time.time()
                if be == "cute-dsl":
                    tacs = [t for t in tacs if t[0][1] >= 128 and t[1][0] * t[1][1] <= 4]
                    r.get_valid_tactics = lambda i, p, _t=tacs: _t
                    try: r.forward(inp, do_preparation=True)
                    except Exception as ex: print("prepare:", str(ex)[:200])
                print(f"--- {name} M={m} {be}: {len(tacs)} variants (prepared in {time.time() - t0:.0f} s)", flush=True)
                for t in tacs:
                    if time.time() - t0 > float(os.environ.get("SWEEP_S", "420")): print("time limit"); break
                    try:
                        us = bench(lambda: r.forward(inp, tactic=t), reps=12); d = ((out.float() - ref.float()).norm() / ref.float().norm()).item()
                        report(name, m, be, t, us, n, k, round(d, 5))
                    except Exception as ex: print(f"{be} {t} failed: {str(ex)[:120]}", flush=True)
            except Exception as ex: print(f"{be} variants failed: {type(ex).__name__}: {str(ex)[:300]}", flush=True)
print("=== best"); 
for name, _, _ in SHAPES:
    for r in sorted((r for r in rows if r["shape"] == name and r["m"] == 2496), key=lambda r: r["us"])[:6]: print(name, round(r["us"], 1), "us", f"{r['mfu'] * 100:.1f}%", r["backend"], r["tactic"], r["same"])
