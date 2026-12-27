"""Where a turn's time to first token goes: the runtime profiler's spans (all processes) of the turns' prefill steps, median per stage."""
import collections, glob, json, statistics as st, sys
ev = [e for f in glob.glob(sys.argv[1] + "/events.*.jsonl") for e in map(json.loads, open(f)) if "t0" in e and "n" in e]
ev.sort(key=lambda e: e["t0"])
d = lambda e: (e["t1"] - e["t0"]) / 1e6
starts = [e for e in ev if e["n"] == "api.render_messages"]
fwd = [e for e in ev if e["n"] == "gpu.llm_forward" and d(e) > 20]
per = collections.defaultdict(list); rows = []
for s in starts:
    f = next((x for x in fwd if x["t0"] > s["t0"]), None)
    if f is None or (f["t0"] - s["t0"]) / 1e6 > 1000: continue
    first = next((x for x in ev if x["n"] == "gpu.llm_forward" and x["t0"] > f["t1"]), None)
    w = [x for x in ev if x["t0"] >= s["t0"] and x["t1"] <= f["t1"] + 1]
    for x in w: per[x["n"]].append(d(x))
    rows.append((d(f), (f["t1"] - s["t0"]) / 1e6, (f["t0"] - s["t0"]) / 1e6))
print(f"{len(rows)} turns: render start -> prefill forward end median {st.median(r[1] for r in rows):.1f} ms; -> forward start {st.median(r[2] for r in rows):.1f}; forward {st.median(r[0] for r in rows):.1f}")
tot = {n: (st.median(v), len(v) / len(rows)) for n, v in per.items()}
for n, (m, c) in sorted(tot.items(), key=lambda kv: -kv[1][0] * kv[1][1])[:40]:
    if m * c > 0.2: print(f"  {m:8.2f} ms x{c:5.1f}  {n}")
s = starts[len(starts) // 2]; f = next(x for x in fwd if x["t0"] > s["t0"])
print("one turn:")
for x in ev:
    if x["t0"] >= s["t0"] and x["t1"] <= f["t1"] + 1 and d(x) > 0.5: print(f"  {(x['t0'] - s['t0']) / 1e6:8.2f} .. {(x['t1'] - s['t0']) / 1e6:8.2f}  {d(x):7.2f}  {x.get('lane')} {x['n']} {str(x.get('m') or '')[:80]}")
