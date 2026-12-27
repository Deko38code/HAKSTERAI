"""MFU and memory bandwidth per stage of the final configuration, from its kernel trace. Peaks: 13.5 / 4.5 / 2.25 PFLOPS FP4 / FP8 / bf16, 8 TB/s."""
from pathlib import Path
import collections, gzip, json, re, statistics as st, sys
R = f"{Path(__file__).resolve().parent}/out/runs/" + sys.argv[1] + "/"
ev = json.load(gzip.open(R + "trace.json.gz"))["traceEvents"]; P4, P8, P16, BW = 13.5e15, 4.5e15, 2.25e15, 8e12
k = sorted((e for e in ev if e.get("ph") == "X" and e.get("cat") == "kernel"), key=lambda e: e["ts"]); short = lambda n: re.sub(r"<.*", "", re.sub(r"\(.*", "", n))
fp4 = [i for i, e in enumerate(k) if "Fp4Gemm" in e["name"]]; groups, cur = [], [fp4[0]]
for a, b in zip(fp4, fp4[1:]):
    if k[b]["ts"] - k[a]["ts"] > 3000 or len(cur) == 128: groups.append(cur); cur = [b]
    else: cur.append(b)
groups.append(cur); P = []
ROLE = [("4-bit matmuls (MLP)", r"Fp4Gemm"), ("attention", r"fmha"), ("linear-attention core", r"gdn|GatedDelta"), ("8-bit matmuls (projections)", r"nvjet.*qqtst|sm100_matMul|fp8_gemm|Fp8"), ("conv + prep", r"conv"), ("norms, SiLU, quantize, rope", r"norm|silu|quant|rope|gate")]
role = lambda n: next((r for r, p in ROLE if re.search(p, n)), "other")
for g in groups:
    if len(g) != 128: continue
    s = k[g[0]:g[-1] + 3]; w = (k[g[-1]]["ts"] + k[g[-1]]["dur"] - s[0]["ts"]) / 1e3; t = collections.Counter()
    for e in s: t[role(e["name"])] += e["dur"] / 1e3
    T = max(int(e["args"]["grid"][0]) for e in s if "_gemma_add_rms_norm_quant" in e["name"]); P.append((T, w, t, s))
print("prefill passes (tokens, wall ms, attention ms):", [(T, round(w, 1), round(t["attention"], 1)) for T, w, t, _ in P])
O = [p for p in P if p[0] in (2112, 2176)]; STEP = int(sys.argv[3]); T, w, t, s = O[STEP - 1]; print(f"ordinary pass of step {STEP}: {T} tokens, wall {w:.1f} ms, kernels {sum(t.values()):.1f} ms, idle {w - sum(t.values()):.1f}")
f4, f8 = T * 64 * 2 * (5120 * 34816 + 17408 * 5120), T * (48 * 2 * (5120 * 16384 + 6144 * 5120) + 16 * 2 * (5120 * 14336 + 6144 * 5120))
C = float(sys.argv[2]) if len(sys.argv) > 2 else 24000; fa = 16 * 4 * 6144 * T * (C - T / 2)
for r, v in t.most_common(): print(f"   {v:6.2f} ms  {r}")
for n, f, p, r in (("4-bit matmuls", f4, P4, "4-bit matmuls (MLP)"), ("8-bit matmuls", f8, P8, "8-bit matmuls (projections)"), (f"attention at {C:.0f} tokens", fa, P16, "attention")): print(f"   {n}: {f / 1e12:.1f} TFLOP in {t[r]:.1f} ms = {f / (t[r] * 1e-3) / 1e15:.2f} PFLOPS = {f / (t[r] * 1e-3) / p * 100:.0f}% of peak; ideal {f / p * 1e3:.1f} ms")
print(f"   whole pass: ideal compute {(f4 / P4 + f8 / P8 + fa / P16) * 1e3:.1f} ms of {w:.1f} -> MFU {(f4 / P4 + f8 / P8 + fa / P16) * 1e3 / w * 100:.0f}%")
u, c = collections.Counter(), collections.Counter()
for e in s: u[short(e["name"])[:90]] += e["dur"] / 1e3; c[short(e["name"])[:90]] += 1
for n, v in u.most_common(14): print(f"     {v:6.2f} ms x{c[n]:4d} {v / c[n] * 1e3:6.1f} us  {n}")
sd = [i for i, e in enumerate(k) if "sdpa" in e["name"]]; enc = [sd[i:i + 27] for i in range(0, len(sd) - 26, 27)]
x = [(k[e[-1]]["ts"] + k[e[-1]]["dur"] - k[e[0]]["ts"]) / 1e3 for e in enc]; y = [k[i]["dur"] for i in sd]; N = 8160
fe = 4 * 1152 * N * N; fl = 2 * N * (1152 * 3456 + 1152 * 1152 + 2 * 1152 * 4304)
print(f"encoder: {len(enc)} passes; 27 blocks {st.median(x):.1f} ms; attention {st.median(y):.0f} us per block = {fe / (st.median(y) * 1e-6) / P16 * 100:.0f}% of bf16 peak; whole {(fe + fl) * 27 / P16 * 1e3:.1f} ms ideal -> MFU {(fe + fl) * 27 / P16 * 1e3 / st.median(x) * 100:.0f}%")
big = collections.defaultdict(list)
for e in k:
    if e["dur"] > 2500: big[short(e["name"])[:80]].append(e["dur"] / 1e3)
for n, v in big.items(): print("long kernel", n, len(v), f"median {st.median(v):.2f} ms"); B = 17.5e9 + 16 * 4096 * C; print(f"   reads {B / 1e9:.1f} GB -> {B / (st.median(v) * 1e-3) / 1e12:.2f} TB/s = {B / (st.median(v) * 1e-3) / BW * 100:.0f}% of 8 TB/s")
