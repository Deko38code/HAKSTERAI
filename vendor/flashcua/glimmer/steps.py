"""Decode (verify) steps of a torch-profiler trace: GPU time per kernel inside each step's annotation, and the time between steps."""
import bisect, collections, gzip, json, re, sys
d = json.load(gzip.open(sys.argv[1])); ev = d["traceEvents"] if isinstance(d, dict) else d
want = sys.argv[2] if len(sys.argv) > 2 else "generation_1"
k = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"])
ts = [e["ts"] for e in k]
ann = sorted((e for e in ev if e.get("cat") == "gpu_user_annotation" and want in e["name"]), key=lambda e: e["ts"])
short = lambda n: re.sub(r"<.*", "", re.sub(r"\(.*", "", n))[:90]
t, c = collections.Counter(), collections.Counter(); busy = []; walls = []
for a in ann:
    i, j = bisect.bisect_left(ts, a["ts"]), bisect.bisect_right(ts, a["ts"] + a["dur"])
    ks = k[i:j]; walls.append(a["dur"] / 1e3); busy.append(sum(e["dur"] for e in ks) / 1e3)
    for e in ks: t[short(e["name"])] += e["dur"] / 1e3; c[short(e["name"])] += 1
n = len(ann); gaps = [(b["ts"] - a["ts"]) / 1e3 for a, b in zip(ann, ann[1:]) if (b["ts"] - a["ts"]) / 1e3 < 30]
med = lambda v: sorted(v)[len(v) // 2] if v else float("nan")
print(f"{n} steps '{want}': annotation wall median {med(walls):.2f} ms, kernels in it {med(busy):.2f} ms, step to step median {med(gaps):.2f} ms")
for s, v in t.most_common(int(sys.argv[3]) if len(sys.argv) > 3 else 30): print(f"  {v / n:7.3f} ms  x{c[s] / n:6.1f}  avg {v / c[s] * 1e3:7.1f} us  {s}")
# what runs between two steps (drafter, sampling): kernels after one step's annotation and before the next
t2, c2 = collections.Counter(), collections.Counter(); m = 0
for a, b in zip(ann, ann[1:]):
    if (b["ts"] - a["ts"]) / 1e3 > 30: continue
    i, j = bisect.bisect_left(ts, a["ts"] + a["dur"]), bisect.bisect_left(ts, b["ts"]); m += 1
    for e in k[i:j]: t2[short(e["name"])] += e["dur"] / 1e3; c2[short(e["name"])] += 1
print(f"between steps: kernels {sum(t2.values()) / max(m, 1):.2f} ms") if m else None
for s, v in t2.most_common(15): print(f"  {v / m:7.3f} ms  x{c2[s] / m:6.1f}  avg {v / c2[s] * 1e3:7.1f} us  {s}")
