"""Prefill passes in a trace: wall time, GPU busy time, and what the GPU waits for.   python3 q4/prefill_wait.py <run>"""
from pathlib import Path
import bisect, collections, gzip, json, re, statistics as st, sys
ev = json.load(gzip.open(f"{Path(__file__).resolve().parent}/out/{sys.argv[1]}/trace.json.gz"))["traceEvents"]
g = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"])
rt = {e["args"]["correlation"]: e for e in ev if e.get("ph") == "X" and e.get("cat") in ("cuda_runtime", "cuda_driver") and "correlation" in e.get("args", {})}
cpu = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") == "user_annotation" and "execute_context_1(" in e["name"]), key=lambda e: e["ts"])
short = lambda n: re.sub(r"<.*", "", re.sub(r"\(.*", "", n.replace("(anonymous namespace)::", "").replace("void ", "")))[-44:]
by = collections.defaultdict(list)
for e in g:
    r = rt.get(e["args"].get("correlation"))
    if r: by[next((i for i, a in enumerate(cpu) if a["ts"] <= r["ts"] < a["ts"] + a["dur"]), None)].append((e, r))
for i, a in enumerate(cpu):
    s = by.get(i, []); n = int(re.search(r"context_1\((\d+)\)", a["name"]).group(1))
    if len(s) < 300: continue
    k = next(j for j, (e, _) in enumerate(s) if "hc_" in e["name"] or "Hc" in e["name"]); s = s[k:]; busy = 0; end = s[0][0]["ts"]; starve = dep = 0
    for e, r in s:
        gap = e["ts"] - end
        if gap > 0:  # was the kernel launched before the GPU ran dry?
            if r["ts"] + r["dur"] > end: starve += gap
            else: dep += gap
        busy += max(0, e["ts"] + e["dur"] - max(end, e["ts"])); end = max(end, e["ts"] + e["dur"])
    calls = collections.Counter(r["name"] for _, r in s)
    print(f"{n:5d} tokens: {len(s)} kernels | wall {(end - s[0][0]['ts']) / 1e3:5.1f} ms = busy {busy / 1e3:5.1f} + waiting for the CPU {starve / 1e3:5.1f} + other gaps {dep / 1e3:4.1f} | launch calls {len(set(id(r) for _, r in s))}: {dict(calls.most_common(3))}")
