"""One decode step as a map: the megakernel's launches, what runs between them, then sampling and the drafter.   python3 q4/step_map.py <run> [list]"""
from pathlib import Path
import collections, gzip, json, re, statistics as st, sys
run, show = sys.argv[1], len(sys.argv) > 2
ev = json.load(gzip.open(f"{Path(__file__).resolve().parent}/out/{run}/trace.json.gz"))["traceEvents"]
def short(n):
    n = n.replace("(anonymous namespace)::", ""); n = re.sub(r"^void ", "", n); n = re.sub(r"<.*", "", re.sub(r"\(.*", "", n)); n = re.sub(r"kernel_cutlass_\w*?(vllm|flashinfer)", r"\1", n); return n[-58:]
g = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"])
mk = [i for i, e in enumerate(g) if "mk<" in e["name"] or short(e["name"]) == "mk"]; steps = []
for a in range(0, len(mk) - 11):  # 11 launches a step, the next step's first one ends it
    w = mk[a:a + 12]; gaps = [g[y]["ts"] - g[x]["ts"] - g[x]["dur"] for x, y in zip(w, w[1:])]
    if gaps[10] == max(gaps) and 2500 > gaps[10] > 600 and max(gaps[:10]) < 400 and g[w[11]]["ts"] - g[w[0]]["ts"] < 6500: steps.append(w)
print(len(steps), "steps"); med = lambda v: st.median(v)
d = [[g[i]["dur"] for i in w[:11]] for w in steps]; print("launches (us):", " ".join(f"{med([x[k] for x in d]):.0f}" for k in range(11)), f"| sum {med([sum(x) for x in d]):.0f}")
print("between launches (us; the sparse attention):", " ".join(f"{med([g[w[k + 1]]['ts'] - g[w[k]]['ts'] - g[w[k]]['dur'] for w in steps]):.0f}" for k in range(10)), f"| sum {med([sum(g[w[k + 1]]['ts'] - g[w[k]]['ts'] - g[w[k]]['dur'] for k in range(10)) for w in steps]):.0f}")
print(f"last launch's end to the next step's first launch: {med([g[w[11]]['ts'] - g[w[10]]['ts'] - g[w[10]]['dur'] for w in steps]):.0f}; whole step {med([g[w[11]]['ts'] - g[w[0]]['ts'] for w in steps]):.0f}")
w = min(steps, key=lambda w: abs(g[w[11]]["ts"] - g[w[0]]["ts"] - med([g[v[11]]["ts"] - g[v[0]]["ts"] for v in steps])))
def lst(a, b, title):
    t0 = g[a]["ts"] + g[a]["dur"]; end = t0; print(title)
    for e in g[a + 1:b + 1]: print(f"  +{e['ts'] - t0:7.1f} gap {e['ts'] - end:5.1f} dur {e['dur']:6.1f}  {short(e['name'])}"); end = max(end, e["ts"] + e["dur"])
lst(w[3], w[4], "a sparse attention between two launches:"); lst(w[10], w[11], "after the verify pass:") if show else None
