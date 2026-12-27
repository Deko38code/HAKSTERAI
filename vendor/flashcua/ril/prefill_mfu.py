"""MFU per kernel role of one prefill pass (kept trace): work / time / peak. B300 peaks 13.5 (FP4), 4.5 (FP8), 2.25 (bf16) PFLOPS."""
T = 2496  # tokens in the traced pass
P = dict(fp4=13.5e15, fp8=4.5e15)
rows = [("MLP gate+up (FP4)", "fp4", 5120 * 34816, 138.6, 64), ("MLP down (FP4)", "fp4", 17408 * 5120, 80.3, 64),
        ("linear-attn q,k,v,z (FP8)", "fp8", 5120 * 16384, 115.7, 48), ("linear-attn out (FP8)", "fp8", 6144 * 5120, 48.7, 48)]
for n, p, w, us, c in rows:
    fl = 2 * T * w; b = T * 0
    print(f"{n:28s} {fl / 1e9:7.0f} GFLOP in {us:6.1f} us = {fl / (us * 1e-6) / 1e15:5.2f} PFLOPS = {fl / (us * 1e-6) / P[p] * 100:4.0f}% of {p.upper()} peak   x{c} = {us * c / 1e3:5.2f} ms, at 80% would be {fl / P[p] / .8 * 1e3 * c:5.2f} ms")
