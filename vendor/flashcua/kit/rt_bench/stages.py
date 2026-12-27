#!/usr/bin/env python3
"""Print median stage times for runs: python rt_bench/stages.py run1 run2 ..."""
import os
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_dashboard as b

BASE = Path(os.getenv("RT_BASE", Path(__file__).resolve().parents[2])) / "runs"
cols = []
for name in sys.argv[1:]:
    d = b.analyze(BASE / name)
    R = d["requests"]
    col = {s["label"]: st.median(r["seg"][s["key"]] for r in R) for s in d["ttft_stages"]}
    col["TTFT"] = st.median(r["ttft"] for r in R)
    col["client build payload"] = st.median(
        next(e[3] for e in r["events"] if e[0] == "client.build_payload") for r in R
    )
    for sp in d["spans"]:
        col["  span " + sp["name"]] = sp["total"]
    cols.append(col)
keys = list(dict.fromkeys(k for c in cols for k in c))
print(" " * 58 + "".join(f"{n[-16:]:>17}" for n in sys.argv[1:]))
for k in keys:
    if k.startswith("  span") and not any(x in k for x in ("api.", "mm.")):
        continue
    print(f"{k[:57]:58}" + "".join(f"{c.get(k, float('nan')):17.2f}" for c in cols))
