"""Prefill steps of a torch-profiler trace: the vision encoder (from its first attention to its last) and the LLM, kernels by GPU time."""
import bisect, collections, gzip, json, re, sys
d = json.load(gzip.open(sys.argv[1])); ev = d["traceEvents"] if isinstance(d, dict) else d
ann = sorted([e for e in ev if e.get("cat") == "gpu_user_annotation" and "generation_0" in e["name"]], key=lambda e: e["ts"])
k = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"])
ts = [e["ts"] for e in k]
short = lambda n: (re.sub(r"<.*", "", re.sub(r"\(.*", "", n))[:80] or "GLK")
n = int(sys.argv[2]) if len(sys.argv) > 2 else 12
for a in ann[1:3]:
    ks = k[bisect.bisect_left(ts, a["ts"]):bisect.bisect_right(ts, a["ts"] + a["dur"])]
    fa = [x for x, e in enumerate(ks) if "FlashAttentionForwardSm100" in e["name"]]
    f = next(x for x, e in enumerate(ks) if "fmha" in e["name"])
    print(f"== {a['name']}: step {a['dur'] / 1e3:.2f} ms, vision {(ks[fa[-1]]['ts'] - ks[fa[0]]['ts']) / 1e3:.2f} ms (first attention to last), LLM from its first attention {(a['ts'] + a['dur'] - ks[f]['ts']) / 1e3:.2f} ms")
    for lo, hi, title in ((fa[0], fa[-1], "vision"), (f, len(ks), "LLM")):
        t, c = collections.Counter(), collections.Counter()
        for e in ks[lo:hi]: t[short(e["name"])] += e["dur"]; c[short(e["name"])] += 1
        print(f"  {title}: kernels {sum(t.values()) / 1e3:.2f} ms")
        for s, v in t.most_common(n): print(f"   {v / 1e3:7.2f} ms x{c[s]:4d}  avg {v / c[s]:8.1f} us  {s}")
