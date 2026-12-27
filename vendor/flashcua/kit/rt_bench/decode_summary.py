#!/usr/bin/env python3
"""Compare decode-phase numbers across runs.

    python rt_bench/decode_summary.py runs/decode_base runs/decode_mtp1_t48 ...
The first run is the reference for the reply-match check.
"""
import json
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_dashboard as b  # noqa: E402


def m(vals):
    vals = [v for v in vals if v is not None]
    return st.median(vals) if vals else float("nan")


ref = None
print(f"{'run':30s} {'tok/s':>7s} {'ms/step':>8s} {'tok/step':>8s} {'fwd':>6s} {'smp':>6s} "
      f"{'draft':>6s} {'idle':>6s} {'ttft':>7s}  replies==ref")
for path in sys.argv[1:]:
    d = b.analyze(Path(path))
    R = d["requests"]
    replies = {r["turn"]: r["reply"] for r in R}
    if ref is None:
        ref = replies
    common = [t for t in replies if t in ref]
    same = sum(replies[t] == ref[t] for t in common)
    dec = [r["decode"] for r in R]
    print(f"{Path(path).name:30s} {m([x['tps'] for x in dec]):7.1f} {m([x['period'] for x in dec]):8.2f} "
          f"{m([x['tok_per_step'] for x in dec]):8.2f} {m([x['gpu_fwd'] for x in dec]):6.2f} "
          f"{m([x['gpu_smp'] for x in dec]):6.2f} {m([x['gpu_draft'] for x in dec]):6.2f} "
          f"{m([x.get('idle') for x in dec]):6.2f} {m([r['ttft'] for r in R]):7.1f}  {same}/{len(common)}")
