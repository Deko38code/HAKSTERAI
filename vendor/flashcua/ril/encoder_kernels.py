"""Kernels of one vision-encoder pass in a kept trace: time per kernel and the order inside a block."""
import collections, gzip, json, re, sys
ev = json.load(gzip.open(sys.argv[1]))["traceEvents"]
k = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") == "kernel"), key=lambda e: e["ts"])
short = lambda n: re.sub(r"<.*", "", re.sub(r"\(.*", "", n))
att = [i for i, e in enumerate(k) if "fmha" in e["name"] and "Causal" not in e["name"]]
runs, cur = [], [att[0]]
for a, b in zip(att, att[1:]):
    if k[b]["ts"] - k[a]["ts"] > 3000 or len(cur) == 27: runs.append(cur); cur = [b]
    else: cur.append(b)
runs.append(cur); runs = [r for r in runs if len(r) == 27]; print("encoder passes", len(runs))
r = runs[len(runs) // 2]; a, b = r[3], r[4]
s = k[r[0]:r[-1] + 1]; w = (s[-1]["ts"] + s[-1]["dur"] - s[0]["ts"]) / 1e3; t, c = collections.Counter(), collections.Counter()
for e in s: t[short(e["name"])[:100]] += e["dur"] / 1e3; c[short(e["name"])[:100]] += 1
print(f"27 blocks: wall {w:.2f} ms, kernels {sum(t.values()):.2f} ms")
for n, v in t.most_common(16): print(f"  {v:6.2f} ms x{c[n]:4d} avg {v / c[n] * 1e3:6.1f} us  {n}")
p = k[a]["ts"]; print("one block:")
for e in k[a:b + 1]: print(f"  +{e['ts'] - p:7.1f} us {e['dur']:6.1f} us grid {e['args'].get('grid')} {short(e['name'])[:100]}")
