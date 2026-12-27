"""The GPU side of the first token in a kernel trace: encoder pass, prefill pass (the largest kernels of each), idle gaps before and between."""
from pathlib import Path
import bisect, collections, gzip, json, re, statistics as st, sys
run = sys.argv[1]
ev = json.load(gzip.open(f"{Path(__file__).resolve().parent}/out/{run}/trace.json.gz"))["traceEvents"]
def short(n):
    m = re.match(r"bmm_(\w+?)_Fp32.*?_t(\d+x\d+x\w+?)_", n)
    if m: return f"MoE bmm {m.group(1)} t{m.group(2)}"
    n = re.sub(r"<.*", "", re.sub(r"\(.*", "", n)); n = re.sub(r"kernel_cutlass_(kernel|kern|decode_gen)_?(kernel)?_?(vllmmodels|vllmmodel_executorkernels|vllmvllm_flash_attn)?", "", n)
    return ("cutlass FP8 GEMM" if "GemmUniversal" in n else n)[:62]
g = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"]); ts = [e["ts"] for e in g]
ann = sorted((e for e in ev if e.get("cat") == "gpu_user_annotation"), key=lambda e: e["ts"])
print(collections.Counter(re.sub(r"\d+", "N", e["name"]) for e in ann).most_common(12))
pre = [e for e in ann if e["name"].startswith("execute_context_1")]
sizes = collections.Counter(e["name"] for e in pre); print(sizes.most_common(12))
# prefill pass: from the block-table gather that precedes a pass with the chunked linear-attention kernel to the last kernel before the next pass
marks = [e["ts"] for e in g if "_gather_block_tables_kernel" in e["name"]] + [g[-1]["ts"] + 1e9]
vis = [e["ts"] for e in g if "flash_fwd_sm100" in e["name"]]
def stats(s):
    busy = end = 0
    for e in s: busy += max(0, e["ts"] + e["dur"] - max(end, e["ts"])); end = max(end, e["ts"] + e["dur"])
    return len(s), busy, sum(e["dur"] for e in s), (max(e["ts"] + e["dur"] for e in s) - s[0]["ts"]) if s else 0
passes = []
for a, b in zip(marks, marks[1:]):
    s = g[bisect.bisect_left(ts, a):bisect.bisect_left(ts, b)]; c = [e for e in s if "GatedDeltaNetChunked" in e["name"]]
    if len(c) >= 30:
        last = max(i for i, e in enumerate(s) if "finalize" in e["name"]); s = s[:last + 12]; passes.append((a, s, c))
big = [p for p in passes if sum(e["dur"] for e in p[2]) > 1000] or passes
print(f"{len(passes)} prefill passes, {len(big)} large")
for nm, P in (("large prefill", big), ("small prefill", [p for p in passes if p not in big])):
    if not P: continue
    q = [stats(p[1]) for p in P]; print(f"{nm}: kernels {st.median(x[0] for x in q):.0f}, wall {st.median(x[3] for x in q) / 1e3:.2f} ms, busy {st.median(x[1] for x in q) / 1e3:.2f} ms, sum {st.median(x[2] for x in q) / 1e3:.2f} ms")
    t, c = collections.Counter(), collections.Counter()
    for p in P:
        for e in p[1]: t[short(e["name"])] += e["dur"]; c[short(e["name"])] += 1
    for k, v in t.most_common(24): print(f"   {v / len(P):8.1f} us x{c[k] / len(P):6.1f} avg {v / c[k]:7.1f}  {k}")
# encoder passes: 27 attention kernels each
E = [vis[i:i + 27] for i in range(0, len(vis), 27)]; t, c = collections.Counter(), collections.Counter(); w = []
for v in E:
    i0 = bisect.bisect_left(ts, v[0]); j = i0
    while j > 0 and g[j]["ts"] - (g[j - 1]["ts"] + g[j - 1]["dur"]) < 60: j -= 1
    k = bisect.bisect_left(ts, v[-1])
    while k + 1 < len(g) and g[k + 1]["ts"] - (g[k]["ts"] + g[k]["dur"]) < 60 and "_gather_block" not in g[k + 1]["name"]: k += 1
    s = g[j:k + 1]; w.append(stats(s))
    for e in s: t[short(e["name"])] += e["dur"]; c[short(e["name"])] += 1
print(f"encoder: {len(E)} passes, kernels {st.median(x[0] for x in w):.0f}, wall {st.median(x[3] for x in w) / 1e3:.2f} ms, busy {st.median(x[1] for x in w) / 1e3:.2f} ms")
for k, v in t.most_common(14): print(f"   {v / len(E):8.1f} us x{c[k] / len(E):6.1f} avg {v / c[k]:7.1f}  {k}")
