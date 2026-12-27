"""Ordinary steps: CPU launch time against GPU time of the prefill pass, and what surrounds it."""
from pathlib import Path
import glob, json, os, statistics as st, sys
R = f"{Path(__file__).resolve().parent}/out/runs/"
for run in sys.argv[1:]:
    f = max(glob.glob(R + run + "/events.*.jsonl"), key=lambda p: (os.path.getsize(p) > 3e6, os.path.getmtime(p)))
    ev = [e for e in map(json.loads, open(f)) if "t0" in e and "n" in e]; ev.sort(key=lambda e: e["t0"])
    g = [e for e in ev if e["n"] == "gpu.llm_forward"]; l = {round(e["t0"] / 1e3): e for e in ev if e["n"] == "gpu.llm_forward.launch"}
    d = lambda e: (e["t1"] - e["t0"]) / 1e6
    big = [e for e in g if 30 < d(e) < 75]; la = [e for e in ev if e["n"] == "gpu.llm_forward.launch" and d(e) > 12]
    print(run, "GPU prefill passes", len(big), "median ms", round(st.median(map(d, big)), 1) if big else None, "| CPU launch of passes >12 ms:", len(la), "median", round(st.median(map(d, la)), 1) if la else None, "| example metas", [e.get("m") for e in big[5:7]])
    e = big[len(big) // 2]; a, b = e["t0"] - 3e6, e["t1"] + 8e6
    for x in ev:
        if x["t1"] > a and x["t0"] < b and d(x) > 0.15: print(f"    {(x['t0'] - e['t0']) / 1e6:8.2f} .. {(x['t1'] - e['t0']) / 1e6:8.2f} ms  {d(x):7.2f}  {x.get('lane')} {x['n']}")
    enc = [e for e in ev if e["n"] == "gpu.vision_encoder" and d(e) > 10]; print("   encoder ms", round(st.median(map(d, enc)), 1))
    import collections; by = collections.defaultdict(list)
    for e in big: by[e["m"]["npad"]].append(round(d(e), 1))
    print("   pass time by graph size", {k: (len(v), st.median(v)) for k, v in sorted(by.items())})
    e = enc[len(enc) // 2]; a, b = e["t0"] - 6e6, e["t1"] + 66e6; print("   one step around its encoder:")
    for x in ev:
        if x["t1"] > a and x["t0"] < b and d(x) > 0.3: print(f"    {(x['t0'] - e['t0']) / 1e6:8.2f} .. {(x['t1'] - e['t0']) / 1e6:8.2f} ms  {d(x):7.2f}  {x.get('lane')} {x['n']} {x.get('m') or ''}"[:170])
