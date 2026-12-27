#!/usr/bin/env python3
"""Round-2 summary: python rt_bench/r2_summary.py run1 run2 ... (cua_replay runs)."""
import os
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_dashboard as b

BASE = Path(os.getenv("RT_BASE", Path(__file__).resolve().parents[2])) / "runs"
FOLDS = (20, 30)
cols, names = [], sys.argv[1:]
for name in names:
    d = b.analyze(BASE / name)
    R = d["requests"]
    reg = [r for r in R if r["turn"] not in FOLDS and r["turn"] != R[0]["turn"]]
    col = {"TTFT median (all)": st.median(r["ttft"] for r in R),
           "TTFT median (non-fold)": st.median(r["ttft"] for r in reg)}
    for f in FOLDS:
        fr = [r for r in R if r["turn"] == f]
        if fr:
            col[f"fold step {f} TTFT"] = fr[0]["ttft"]
            col[f"fold step {f} images encoded"] = fr[0]["images_encoded"]
            col[f"fold step {f} tokens prefilled"] = fr[0]["prefill_tokens"]
    for s in d["ttft_stages"]:
        col[s["label"][:52]] = st.median(r["seg"].get(s["key"], 0) for r in reg)
    import json
    cj = json.loads((BASE / name / "client.json").read_text())["requests"]
    pw = [r.get("prewarm_ms") for r in cj if r.get("prewarm_ms")]
    if pw:
        col["prewarm requests"] = len(pw)
        col["prewarm ms median"] = st.median(pw)
        col["prewarm ms max"] = max(pw)
    col["client frame prep ms"] = st.median(r.get("frame_prep_ms", 0) for r in cj)
    col["body MB (median)"] = st.median(r["payload_bytes"] for r in cj) / 1e6
    for sp in d["spans"]:
        if sp["name"] in ("api.process_outputs", "api.pre_generate", "api.json_parse_validate",
                          "api.image_decode", "api.http_recv_body", "api.base64_decode"):
            col["  span " + sp["name"]] = sp["total"]
    cols.append(col)
keys = list(dict.fromkeys(k for c in cols for k in c))
print(" " * 54 + "".join(f"{n[-15:]:>16}" for n in names))
for k in keys:
    print(f"{k[:53]:54}" + "".join(f"{c.get(k, float('nan')):16.2f}" for c in cols))
