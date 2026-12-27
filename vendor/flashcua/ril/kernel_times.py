"""GPU kernels of a torch-profiler trace, grouped by engine phase (vision encoder, prefill, decode step, drafter)."""
import collections, glob, gzip, json, re, sys
files = sorted(glob.glob(sys.argv[1] + "/**/*.json*", recursive=True)); print("trace files", [f.split("/")[-1] for f in files])
best = None
for f in files:
    d = json.load(gzip.open(f) if f.endswith(".gz") else open(f)); ev = d["traceEvents"] if isinstance(d, dict) else d
    k = [e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")]
    if best is None or len(k) > len(best[0]): best = (k, ev)
k, ev = best; k.sort(key=lambda e: e["ts"]); print("kernels", len(k))
short = lambda n: re.sub(r"<.*", "", re.sub(r"\(.*", "", n))[:80]
# passes: kernels separated by gaps in GPU work; classified by how long they are and what they run
groups, cur = [], [k[0]]
for e in k[1:]:
    end = max(x["ts"] + x["dur"] for x in cur[-4:])
    if e["ts"] - end > 60: groups.append(cur); cur = [e]
    else: cur.append(e)
groups.append(cur)
span = lambda g: (g[-1]["ts"] + g[-1]["dur"] - g[0]["ts"]) / 1e3
print("busy stretches (ms):", [round(span(g), 1) for g in groups][:60])
def show(title, gs, top=28):
    if not gs: return
    n = len(gs); t, c, ex = collections.Counter(), collections.Counter(), {}
    for g in gs:
        for e in g: s = short(e["name"]); t[s] += e["dur"] / 1e3; c[s] += 1; ex.setdefault(s, e["name"])
    print(f"\n== {title}: {n} stretches, wall {sum(map(span, gs)) / n:.2f} ms each, kernels {sum(t.values()) / n:.2f} ms")
    for s, v in t.most_common(top): print(f"  {v / n:8.3f} ms  x{c[s] / n:7.1f}  avg {v / c[s] * 1e3:8.1f} us  {s}")
big = [g for g in groups if span(g) > 40]; show("long stretches (encoder + prefill)", big)
small = [g for g in groups if 3 < span(g) < 25]; show("short stretches (decode steps, encoder alone)", small)
# the longest stretch in order, runs of the same kernel merged: shows the phases
g = max(big or groups, key=len); seq = []
for e in g:
    s = short(e["name"]); d = e["dur"] / 1e3
    if seq and seq[-1][0] == s: seq[-1][1] += d; seq[-1][2] += 1
    else: seq.append([s, d, 1, (e["ts"] - g[0]["ts"]) / 1e3])
print("\n== one long stretch in order (first 150 runs)"); [print(f"  +{a:7.2f} {d:7.3f} ms x{n:<3d} {s}") for s, d, n, a in seq[:150]]
gaps = sum(max(0, b["ts"] - a["ts"] - a["dur"]) for a, b in zip(g, g[1:])) / 1e3; print(f"idle between kernels in that stretch: {gaps:.2f} ms of {span(g):.2f}")
