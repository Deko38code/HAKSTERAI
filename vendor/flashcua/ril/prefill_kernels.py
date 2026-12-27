"""Kernels of single prefill passes in a kept trace: grouped by role, with the order inside one layer of each type."""
import collections, gzip, json, re, statistics as st, sys
ev = json.load(gzip.open(sys.argv[1]))["traceEvents"]
k = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") == "kernel"), key=lambda e: e["ts"])
short = lambda n: re.sub(r"<.*", "", re.sub(r"\(.*", "", n))
# a prefill pass: from the first LLM input norm after an idle gap / encoder to the LM head; found by its 64 NVFP4 down-projections.
FP4 = re.compile(r"blockscaled|fp4_gemm|GemmUniversal|gemm_sm100.*Fp4|cutlass::.*Gemm", re.I); fp4 = [i for i, e in enumerate(k) if FP4.search(e["name"]) and "gdn" not in e["name"] and "fmha" not in e["name"]]
groups, cur = [], [fp4[0]]
for a, b in zip(fp4, fp4[1:]):
    if k[b]["ts"] - k[a]["ts"] > 3000: groups.append(cur); cur = [b]
    else: cur.append(b)
groups.append(cur); out = []
for g in groups:
    g = g[:128]                       # (a pass is 64 layers x 2; decode steps may follow without a gap)
    if len(g) == 128:
        s = k[g[0]:g[-1] + 1]; w = (s[-1]["ts"] + s[-1]["dur"] - s[0]["ts"]) / 1e3
        if 25 < w < 90: out.append((w, s))
print("fp4 runs", [len(g) for g in groups][:40]); print("prefill passes found", len(out), "walls", [round(w, 1) for w, _ in out])
R = [("FP4 GEMM", r"blockscaled|GemmUniversal|cutlass::.*[Gg]emm|fp4_gemm"), ("FP8 GEMM", r"nvjet|cublasLt"), ("attention", r"fmha"), ("linear attention", r"gated_delta|gdn|GatedDelta"), ("norm / quantize", r"norm|quant|silu|fp4"), ("conv", r"conv")]
role = lambda n: next((r for r, p in R if re.search(p, n)), "other")
out.sort(key=lambda x: x[0]); w, s = out[len(out) // 2]; t, c, u, cu = collections.Counter(), collections.Counter(), collections.Counter(), collections.Counter()
for e in s: r = role(e["name"]); t[r] += e["dur"] / 1e3; c[r] += 1; u[(r, short(e["name"])[:95])] += e["dur"] / 1e3; cu[(r, short(e["name"])[:95])] += 1
busy = 0; end = 0
for e in s: busy += max(0, e["ts"] + e["dur"] - max(end, e["ts"])); end = max(end, e["ts"] + e["dur"])
print(f"median pass: wall {w:.1f} ms, GPU busy {busy / 1e3:.1f} ms, idle between kernels {w - busy / 1e3:.1f} ms, {len(s)} kernels")
for r, v in t.most_common(): print(f"  {v:6.2f} ms x{c[r]:4d} {r}")
for (r, n), v in u.most_common(26): print(f"    {v:6.2f} ms x{cu[(r, n)]:4d} avg {v / cu[(r, n)] * 1e3:6.1f} us [{r}] {n}")
i = [j for j, e in enumerate(s) if FP4.search(e["name"]) and "gdn" not in e["name"] and "fmha" not in e["name"]]; a, b = i[40], i[48]
print("order across ~4 layers:"); p = s[a]["ts"]
for e in s[a:b + 1]: print(f"   +{(e['ts'] - p):8.1f} us {e['dur']:7.1f} us  grid {e['args'].get('grid')} {short(e['name'])[:80]}")
