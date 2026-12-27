#!/usr/bin/env python3
"""Print stage medians for one or more runs side by side.

    python rt_bench/summarize.py prefill_base prefill_cfg1
"""
import hashlib
import os
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_dashboard as b  # noqa: E402

BASE = Path(os.environ.get("RT_BASE", Path(__file__).resolve().parents[2]))
runs = sys.argv[1:]
data = {r: b.analyze(BASE / "runs" / r) for r in runs}
med = lambda xs: st.median(xs)
print(f"{'':52s}" + "".join(f"{r[-16:]:>17s}" for r in runs))


def row(label, fn):
    print(f"{label:52s}" + "".join(f"{fn(data[r]['requests']):17.2f}" for r in runs))


row("time to first token (ms)", lambda R: med([r["ttft"] for r in R]))
for s in b.TTFT_STAGES:
    row("  " + s[1][:50], lambda R, k=s[0]: med([r["seg"][k] for r in R]))
row("tokens prefilled per turn", lambda R: med([r["prefill_tokens"] for r in R]))
row("prefill steps per turn", lambda R: med([r["prefill_steps"] for r in R]))
row("decode step (ms)", lambda R: med([r["decode"]["period"] for r in R]))
row("decode tok/s", lambda R: med([r["decode"]["tps"] for r in R]))
for r in runs:
    R = data[r]["requests"]
    modes = sorted({m for q in R for m in q["prefill_modes"]})
    h = hashlib.sha1("\n".join(q["reply"] for q in R).encode()).hexdigest()[:10]
    print(f"{r}: prefill graph modes {modes}; replies hash {h}")
