#!/usr/bin/env python3
"""Check two runs sent the engine the same prompts: python check_equal.py runA runB

Compares, turn by turn, the fingerprint of the prompt token ids recorded in
the `api.pre_generate` span, plus prompt token counts and replies. Both runs
must have used the same --frame-tag.
"""
import os
import json
import sys
from pathlib import Path

BASE = Path(os.getenv("RT_BASE", Path(__file__).resolve().parents[2])) / "runs"


def load(name):
    run = BASE / name
    client = json.loads((run / "client.json").read_text())
    evs = []
    for f in run.glob("events.*.jsonl"):
        for line in open(f):
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            if e["n"] == "api.pre_generate":
                evs.append(e)
    out = []
    for r in client["requests"]:
        fp = [e["m"] for e in evs if r["t_send"] <= e["t0"] <= r["t_done"]]
        m = fp[0] if fp else {}
        out.append((m.get("ntok"), m.get("ids_crc"), (r.get("usage") or {}).get("prompt_tokens"), r["reply"]))
    return out


a, b = load(sys.argv[1]), load(sys.argv[2])
assert len(a) == len(b), (len(a), len(b))
bad = [i for i, (x, y) in enumerate(zip(a, b)) if x != y]
has_fp = all(x[1] is not None for x in a + b)
print(f"{len(a)} turns, fingerprints present: {has_fp}, differing turns: {bad}")
for i in bad[:5]:
    print(" ", i, a[i], b[i])
sys.exit(1 if bad or not has_fp else 0)
