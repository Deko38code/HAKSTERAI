#!/usr/bin/env python3
"""Measure how far the target logits of a run drift from a reference run.

Both runs must be made with VLLM_RT_DUMP_TOP2=1 (top-2 target logits per
verified position) on the same replay. Tokens are aligned per turn up to the
first diverging token.

    python rt_bench/logit_drift.py runs/decode2_plain_dbg runs/decode2_mtp6_dbg
"""
import glob
import json
import statistics as st
import sys


def load(run):
    top2, steps = [], []
    for f in glob.glob(run + "/events.*.jsonl"):
        for line in open(f):
            if '"dbg.top2"' not in line and '"worker.step_tokens"' not in line:
                continue
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            (top2 if e["n"] == "dbg.top2" else steps).append(e)
    top2.sort(key=lambda e: e["t0"])
    steps.sort(key=lambda e: e["t0"])
    # Pair each emitted step with its logits dump: same order, but a dump can
    # exist for a step whose output was discarded, so skip non-matching ones.
    pairs, k = [], 0
    for s in steps:
        ids = s["m"]["ids"][: s["m"]["n"]]
        while k < len(top2) and (
            len(top2[k]["m"]["ids"]) < len(ids)
            # bf16 logits tie exactly quite often, so the sampled token can
            # be either of the top two.
            or any(t not in top2[k]["m"]["ids"][j] for j, t in enumerate(ids))
        ):
            k += 1
        if k == len(top2):
            break
        pairs.append((top2[k], s))
        k += 1
    client = json.load(open(run + "/client.json"))
    turns = {}
    for r in client["requests"]:
        seq = []
        for t2, s in pairs:
            if not (r["t_send"] <= s["t0"] <= r["t_done"] + 5_000_000):
                continue
            for j, tok in enumerate(s["m"]["ids"][: s["m"]["n"]]):
                ids, vals = t2["m"]["ids"][j], t2["m"]["vals"][j]
                seq.append((tok, ids[0], vals[0], vals[0] - vals[1], ids[1], j))
        turns[r["turn"]] = seq
    return turns


ref, run = load(sys.argv[1]), load(sys.argv[2])
dv, dm, flips = [], [], []
for turn in sorted(ref):
    a, b = ref[turn], run.get(turn, [])
    for k, (x, y) in enumerate(zip(a, b)):
        if x[0] != y[0]:
            flips.append((turn, k, x, y))
            break
        dv.append(abs(x[2] - y[2]))
        dm.append(abs(x[3] - y[3]))
margins = sorted(x[3] for t in ref.values() for x in t)
n = len(margins)
q = lambda v, p: sorted(v)[min(len(v) - 1, int(p * len(v)))]
ties = sum(m == 0 for m in margins)
print(f"exact top-2 ties in reference: {ties} / {n}")
print(f"aligned tokens: {len(dv)}  turns: {len(ref)}  diverging turns: {len(flips)}")
print(f"|d top-1 logit|   median {st.median(dv):.4f}  p90 {q(dv, .9):.4f}  p99 {q(dv, .99):.4f}  max {max(dv):.4f}")
print(f"|d top1-top2 gap| median {st.median(dm):.4f}  p90 {q(dm, .9):.4f}  p99 {q(dm, .99):.4f}  max {max(dm):.4f}")
for eps in (0.03, 0.06, 0.125, 0.25, 0.5, 1.0):
    print(f"reference tokens with gap < {eps:<5}: {sum(m < eps for m in margins):4d} / {n}")
for turn, k, x, y in flips:
    print(f"turn {turn:2d} token {k:3d}: ref tok {x[0]} gap {x[3]:.4f} (runner-up {x[4]}) | run tok {y[0]} gap {y[3]:.4f} (runner-up {y[4]}) row-in-step {y[5]}")
