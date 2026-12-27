"""GPU time of the vision encoder and the prefill by screenshot size, from res_sweep.py's requests and the server's event log.   python3 q4/res_table.py <run> [<run>]"""
from pathlib import Path
import glob, json, os, statistics as st, sys
O = f"{Path(__file__).resolve().parent}/out/"; per = {}; odd = []
for run in sys.argv[1:]:
    R = json.load(open(O + run + "/sweep.json")); E = []
    for f in glob.glob(O + run + "/events.*.jsonl"):
        for l in open(f):
            e = json.loads(l)
            if e.get("lane") == "gpu" and e["n"] in ("gpu.vision_encoder", "gpu.llm_forward"): E.append(e)
    E.sort(key=lambda e: e["t0"])
    for r in R:
        if not r["warm"]: continue
        w = [e for e in E if r["t0"] <= e["t0"] < r["t1"]]; enc = [e for e in w if e["n"] == "gpu.vision_encoder"]; pre = [e for e in w if e["n"] == "gpu.llm_forward"]; pre = pre if len(pre) == 1 and r["image_tokens"] < pre[0]["m"]["ntok"] <= r["image_tokens"] + 400 and pre[0]["m"]["npad"] <= pre[0]["m"]["ntok"] + 40 else []
        if len(enc) != 1 or len(pre) != 1: odd.append((run, r["size"], len(enc), [(e["m"]["ntok"], e["m"].get("cg")) for e in w if e["n"] == "gpu.llm_forward"])); continue
        per.setdefault((r["size"], run), []).append(((enc[0]["t1"] - enc[0]["t0"]) / 1e6, (pre[0]["t1"] - pre[0]["t0"]) / 1e6, pre[0]["m"]["ntok"], pre[0]["m"]["npad"], pre[0]["m"]["cg"], r["round"], r["grid"], r["image_tokens"], (r["t1"] - r["t0"]) / 1e6))
sizes = sorted({s for s, _ in per}, key=lambda s: int(s.split("x")[0])); runs = sys.argv[1:]; out = []
print("size        image tokens  prefill tokens (padded)   encoder ms: " + " / ".join(runs) + "   prefill ms: " + " / ".join(runs) + "   spread within a run (p10-p90)")
for s in sizes:
    g = {r: per.get((s, r), []) for r in runs}; a = [x for v in g.values() for x in v]; m = lambda v, i: st.median(x[i] for x in v); q = lambda i: (lambda v: f"{v[len(v) // 10]:.1f}-{v[9 * len(v) // 10]:.1f}")(sorted(x[i] for x in a))
    out.append(dict(size=s, image_tokens=a[0][7], patches=a[0][7] * 4, prefill_tokens=int(m(a, 2)), encoder_ms=round(m(a, 0), 2), prefill_ms=round(m(a, 1), 2), n=len(a)))
    print(f"{s:10s} {a[0][7]:8d} {int(m(a, 2)):10d} ({int(m(a, 3))}, {'/'.join(sorted({x[4] for x in a}))})      " + " / ".join(f"{m(g[r], 0):6.2f}" for r in runs if g[r]) + "      " + " / ".join(f"{m(g[r], 1):6.2f}" for r in runs if g[r]) + f"      {q(0)} | {q(1)}   n={len(a)}")
print("requests without exactly one encoder pass and one prefill:", len(odd), odd[:4]); json.dump(out, open(O + "res_sweep.json", "w"), indent=1)
