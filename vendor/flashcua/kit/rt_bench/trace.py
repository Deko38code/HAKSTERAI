#!/usr/bin/env python3
"""Print the engine/GPU step trace of chosen turns up to first token.

    python rt_bench/trace.py <run> [turn ...]
"""
import glob
import json
import os
import sys
from pathlib import Path

BASE = Path(os.environ.get("RT_BASE", Path(__file__).resolve().parents[2]))
run = BASE / "runs" / sys.argv[1]
turns = [int(t) for t in sys.argv[2:]] or [12]
evs = []
for f in glob.glob(str(run / "events.*.jsonl")):
    evs += [json.loads(line) for line in open(f) if line.strip()]
evs.sort(key=lambda e: e["t0"])
client = json.load(open(run / "client.json"))
KEEP = ("gpu.", "engine.schedule", "engine.execute_model", "engine.add_request",
        "engine.sample_tokens", "worker.wait")
for r in client["requests"]:
    if r["turn"] not in turns:
        continue
    w0, w1 = r["t_send"], r["t_first_token"] + 3_000_000
    print(f"turn {r['turn']}  first token at {(r['t_first_token'] - w0) / 1e6:.1f} ms")
    for e in evs:
        if w0 <= e["t0"] <= w1 and e["n"].startswith(KEEP):
            print(f"  +{(e['t0'] - w0) / 1e6:7.1f} {e['lane']:3s} {e['n']:28s}"
                  f" {(e['t1'] - e['t0']) / 1e6:7.2f} ms  {e.get('m', '')}")
