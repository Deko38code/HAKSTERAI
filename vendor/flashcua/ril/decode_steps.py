"""Decode: steps per reply, tokens per step, time between token deliveries, and the engine's timeline of one reply."""
from pathlib import Path
import glob, json, os, statistics as st, sys
R = f"{Path(__file__).resolve().parent}/out/runs/"
for run in sys.argv[1:]:
    rq = json.load(open(R + run + "/client.json"))["requests"]
    f = max(glob.glob(R + run + "/events.*.jsonl"), key=lambda p: (os.path.getsize(p) > 2e6, os.path.getmtime(p)))
    ev = [e for e in map(json.loads, open(f)) if "t0" in e and "n" in e]; ev.sort(key=lambda e: e["t0"]); d = lambda e: (e["t1"] - e["t0"]) / 1e6
    ts = [e for e in ev if e["n"] == "worker.step_tokens"]; gaps, n = [], []
    for a, b in zip(ts, ts[1:]):
        g = (b["t0"] - a["t0"]) / 1e6
        if g < 15: gaps.append(g); n.append(b["m"]["n"])
    print(run, f"| decode steps {len(gaps)}, time per step median {st.median(gaps):.2f} mean {st.mean(gaps):.2f} ms | tokens per step mean {st.mean(n):.2f} -> {st.mean(n) / st.mean(gaps) * 1e3:.0f} tok/s in steady decode")
    i = len(ts) // 2
    while not (all((ts[i + j + 1]["t0"] - ts[i + j]["t0"]) / 1e6 < 12 for j in range(3))): i += 1
    a, b = ts[i]["t0"] - 1e6, ts[i + 2]["t0"] + 1e6
    if "-v" in os.environ.get("V", "-v"):
        for x in ev:
            if x["t1"] > a and x["t0"] < b and d(x) > 0.05: print(f"    {(x['t0'] - a) / 1e6:7.2f} .. {(x['t1'] - a) / 1e6:7.2f}  {d(x):6.2f} ms {x.get('lane')} {x['n']} {str(x.get('m') or '')[:70]}")
