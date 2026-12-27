#!/usr/bin/env python3
"""Split each prefill forward's GPU time by layer type (needs a run made with
VLLM_RT_PROFILE_FINE=1).   python rt_bench/layer_split.py <run>"""
import glob
import json
import os
import statistics as st
import sys
from pathlib import Path

BASE = Path(os.environ.get("RT_BASE", Path(__file__).resolve().parents[2]))
run = BASE / "runs" / sys.argv[1]
evs = []
for f in glob.glob(str(run / "events.*.jsonl")):
    evs += [json.loads(line) for line in open(f) if line.strip()]
gpu = sorted((e for e in evs if e["lane"] == "gpu"), key=lambda e: e["t0"])
client = json.load(open(run / "client.json"))
rows = []
for r in client["requests"]:
    w0, w1 = r["t_send"], r["t_first_token"]
    fw = [e for e in gpu if e["n"] == "gpu.llm_forward" and w0 <= e["t0"] <= w1
          and e.get("m", {}).get("ntok", 0) > 8]
    for f in fw:
        inner = [e for e in gpu if f["t0"] <= e["t0"] and e["t1"] <= f["t1"]]
        d = lambda n: sum(e["t1"] - e["t0"] for e in inner if e["n"] == n) / 1e6
        tot = (f["t1"] - f["t0"]) / 1e6
        a, g = d("gpu.attn_core"), d("gpu.gdn_core")
        rows.append((r["turn"], f["m"]["ntok"], f["m"]["npad"], (r.get("usage") or {}).get("prompt_tokens"),
                     tot, a, g, tot - a - g))
print(f"{'turn':>4} {'ntok':>5} {'npad':>5} {'ctx':>6} {'fwd ms':>7} {'attn(8)':>8} {'linattn(24)':>11} {'mlp+rest':>9}")
for row in rows:
    print(f"{row[0]:4d} {row[1]:5d} {row[2]:5d} {str(row[3]):>6} {row[4]:7.1f} {row[5]:8.1f} {row[6]:11.1f} {row[7]:9.1f}")
m = lambda i: st.median(r[i] for r in rows)
print(f"median: fwd {m(4):.1f}  attention {m(5):.1f}  linear-attention {m(6):.1f}  mlp+rest {m(7):.1f}  (tokens {m(1):.0f}, padded {m(2):.0f})")
