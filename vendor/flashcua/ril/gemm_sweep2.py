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

def main():
    ref = {}
    r = G.get_cutlass_fp4_gemm_module(major, minor).cutlass_fp4_gemm_runner(); ws = G._get_stream_cache_buf("mm_fp4_workspace", G.DEFAULT_WORKSPACE_SIZE, dev)
    res = {}
    for name, n, k in SHAPES:
        for m in (2112, 2176, 2496, 2560):
            a, b, sa, sb, alpha = case(m, n, k); out = torch.empty((m, n), device=dev, dtype=torch.bfloat16)
            us = bench(lambda: G.mm_fp4(a, b, sa, sb, alpha, torch.bfloat16, out, backend="cute-dsl")); torch.cuda.synchronize(); ref = out.clone(); report(name, m, "cute-dsl", "default", us, n, k, 0.0); base = us
            inp = [a, b, sa, sb, alpha, torch.bfloat16, out, 16, True, ws]
            for t in r.get_valid_tactics(inp, None):
                us = bench(lambda: r.forward(inp, tactic=t)); res[(name, t, m)] = (us, base, torch.equal(out, ref))
    for name, n, k in SHAPES:
        ts = sorted({t for (nm, t, _) in res if nm == name}, key=lambda t: sum(res[(name, t, m)][0] / res[(name, t, m)][1] for m in (2112, 2176, 2496, 2560)))
        for t in ts[:8]: print("TOP", name, "variant", t, " ".join(f"M={m}: {res[(name, t, m)][0]:.1f} us ({res[(name, t, m)][0] / res[(name, t, m)][1]:.2f}x, same={res[(name, t, m)][2]})" for m in (2112, 2176, 2496, 2560)), flush=True)

if __name__ == "__main__": main()
