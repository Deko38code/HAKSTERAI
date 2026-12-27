"""One large prefill pass: totals per kernel without the encoder, and the kernel sequence of a few layers."""
from pathlib import Path
import bisect, collections, gzip, json, re, statistics as st, sys
run, show = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 0
ev = json.load(gzip.open(f"{Path(__file__).resolve().parent}/out/{run}/trace.json.gz"))["traceEvents"]
def short(n):
    m = re.match(r"bmm_(\w+?)_Fp32.*?_t(\d+x\d+x\w+?)_", n)
    if m: return f"MoE bmm {m.group(1)} t{m.group(2)}"
    if "GemmUniversal" in n:
        return "cutlass FP8 GEMM"
    n = n.replace("(anonymous namespace)::", "").replace("void ", "", 1) if n.startswith("void ") else n
    n = re.sub(r"\(.*", "", n); n = re.sub(r"kernel_cutlass_(kernel|kern|decode_gen)_?(kernel)?_?(vllmmodels|vllmmodel_executorkernels|vllmvllm_flash_attn)?", "", n)
    return re.sub(r"<.*", "<>", n)[:70]
g = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset")), key=lambda e: e["ts"]); ts = [e["ts"] for e in g]
r = [i for i, e in enumerate(g) if "GatedDeltaNetChunked" in e["name"]]
passes, cur = [], [r[0]]
for a, b in zip(r, r[1:]):
    if g[b]["ts"] - g[a]["ts"] > 3000: passes.append(cur); cur = []
    cur.append(b)
passes.append(cur); passes = [p for p in passes if len(p) == 30 and sum(g[i]["dur"] for i in p) > 1200]
t, c, W, B, N = collections.Counter(), collections.Counter(), [], [], []
for p in passes:
    i = p[0]
    while not ("_gather_block_tables" in g[i]["name"] or "flash_fwd" in g[i]["name"] or "FlashAttentionForward" in g[i]["name"]): i -= 1
    while "GatedDelta" not in g[i]["name"] and "_hc_" not in g[i]["name"] and "hc" not in g[i]["name"].lower(): i += 1
    j = p[-1]
    while "finalize" not in g[j]["name"]: j += 1
    k = j
    while "finalize" not in g[k + 1]["name"] and g[k + 1]["ts"] - g[k]["ts"] < 200 and k - j < 80: k += 1
    s = g[i:k + 1]; end = busy = 0
    for e in s: busy += max(0, e["ts"] + e["dur"] - max(end, e["ts"])); end = max(end, e["ts"] + e["dur"]); t[short(e["name"])] += e["dur"]; c[short(e["name"])] += 1
    W.append(end - s[0]["ts"]); B.append(busy); N.append(len(s))
n = len(passes); print(f"{run}: {n} passes, kernels {st.median(N):.0f}, wall {st.median(W) / 1e3:.2f} ms, busy {st.median(B) / 1e3:.2f} ms, sum {sum(t.values()) / n / 1e3:.2f} ms")
for k, v in t.most_common(34): print(f"  {v / n:8.1f} us x{c[k] / n:6.1f} avg {v / c[k]:7.1f}  {k}")
if show:
    p = passes[len(passes) // 2]; a = p[6] ; b = p[11]; t0 = g[a]["ts"]
    for e in g[a:b + 1]: print(f"   +{e['ts'] - t0:8.1f} {e['dur']:7.1f}  s{e['args'].get('stream')} {str(e['args'].get('grid')):18s} {short(e['name'])}")
