"""Decode steps in a kernel trace: wall time, kernels, GPU busy / idle, by role; the kernel order of a few layers."""
from pathlib import Path
import bisect, collections, gzip, json, re, statistics as st, sys
run, show = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 0
ev = json.load(gzip.open(f"{Path(__file__).resolve().parent}/out/{run}/trace.json.gz"))["traceEvents"]
def short(n):
    m = re.match(r"bmm_(\w+?)_Fp32.*?_t(\d+x\d+x\w+?)_", n)
    if m: return f"MoE bmm {m.group(1)} t{m.group(2)}"
    n = n.replace("(anonymous namespace)::", "").replace("void ", "", 1) if n.startswith("void ") else n
    n = re.sub(r"<.*", "", re.sub(r"\(.*", "", n)); n = re.sub(r"kernel_cutlass_(kernel|kern|decode_gen)_?(kernel)?_?(vllmmodels|vllmmodel_executorkernels|vllmvllm_flash_attn)?", "", n)
    return ("cutlass FP8 GEMM" if "GemmUniversal" in n else n)[:60]
g = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"]); ts = [e["ts"] for e in g]
mark = [e["ts"] for e in g if "_gather_block_tables_kernel" in e["name"]]; an = [dict(ts=t) for t in mark]
per = [b["ts"] - a["ts"] for a, b in zip(an, an[1:]) if 500 < b["ts"] - a["ts"] < 12000]; P = st.median(per)
print(f"{run}: {len(per)} steps, period median {P / 1e3:.2f} ms (with the profiler on)")
rows, tot, cnt = [], collections.Counter(), collections.Counter(); sel = [a for a, b in zip(an, an[1:]) if abs(b["ts"] - a["ts"] - P) < .08 * P][10:110]
for a in sel:
    s = g[bisect.bisect_left(ts, a["ts"]):bisect.bisect_left(ts, a["ts"] + P)]; busy = end = 0
    for e in s: busy += max(0, e["ts"] + e["dur"] - max(end, e["ts"])); end = max(end, e["ts"] + e["dur"]); tot[short(e["name"])] += e["dur"]; cnt[short(e["name"])] += 1
    rows.append((len(s), busy, sum(e["dur"] for e in s)))
n = len(sel); print(f"per step: {st.median(r[0] for r in rows):.0f} kernels, busy {st.median(r[1] for r in rows) / 1e3:.2f} ms, sum of durations {st.median(r[2] for r in rows) / 1e3:.2f} ms, idle {(P - st.median(r[1] for r in rows)) / 1e3:.2f} ms")
for k, v in tot.most_common(34): print(f"  {v / n:8.1f} us  x{cnt[k] / n:6.1f}  avg {v / cnt[k]:6.1f}  {k}")
if show:
    a = sel[n // 2]; s = g[bisect.bisect_left(ts, a["ts"]):bisect.bisect_left(ts, a["ts"] + P)]; i = [j for j, e in enumerate(s) if "routingIndices" in e["name"]]; p = s[i[6]]["ts"]
    print("from one MoE layer over the next 4 layers:")
    for e in s[i[6]:i[10] + 1]: print(f"   +{e['ts'] - p:7.1f} us {e['dur']:6.1f}  s{e['args'].get('stream')}  grid {e['args'].get('grid')} {short(e['name'])}")
