"""What one session on the Mac really did, from its log (and the server's GPU events, if recorded):  timeline.py <mac log> [<events dir>] [--from ms] [--span ms]"""
import glob, json, re, statistics as st, sys

a = [x for x in sys.argv[1:] if not x.startswith("--")]; opt = lambda n, d: float(sys.argv[sys.argv.index("--" + n) + 1]) if "--" + n in sys.argv else d
L = json.load(open(a[0])); off, rtt = L[0]["offset"], L[0]["rtt"]
F = {x["frame"]: x for x in L if "frame" in x and "t" in x}; A = [x["act"] for x in L if "act" in x]; T = {x["turn"]["n"]: x["turn"] for x in L if "turn" in x}; S = [x for x in L if "said" in x]; q = lambda v, p: sorted(v)[int(p * (len(v) - 1))]
real = [x for x in A if x.get("text") not in (None, "«noop!»", "«done!»") and x["frame"] in F]
def row(n, v): print(f"  {n:44s} {len(v):4d}  median {st.median(v):6.1f}  p90 {q(v, .9):6.1f}  worst {max(v):6.1f} ms") if v else None
print(f"round trip {rtt:.1f} ms; {len(F)} frames, {len(A)} actions, {len(real)} of them real"); t0 = min(f["t"] for f in F.values())
row("capture, compare, compress", [f["ready"] - f["t"] for f in F.values()]); row("frame taken -> at the server", [t["got"] - off - t["t_cap"] for t in T.values() if t["frame"] is not None]); row("at the server -> first token", [t["first"] - t["got"] for t in T.values() if t["frame"] is not None])
row("frame taken -> first event carried out", [x["steps"][0]["done"] - x["t"] for x in real if x["steps"]]); row("frame taken -> last event carried out", [x["steps"][-1]["done"] - x["t"] for x in real if x["steps"]]); one = [x for x in real if len(x["steps"]) == 1]; row("  of these, single events", [x["steps"][0]["done"] - x["t"] for x in one])
row("event complete here -> carried out", [s["done"] - s["got"] for x in real for s in x["steps"]])
for s in S:
    h = [T[x["n"]] for x in A if x["n"] in T and any(abs(y[1] - s["at"]) < .01 for y in T[x["n"]]["heard"])]
    if h: x = next(x for x in A if x["n"] == h[0]["n"]); print(f"  sentence {s['said'][:50]!r}: -> first event {(x['steps'][0]['done'] if x['steps'] else x['last']) - s['at']:.0f} ms, whole action {(x['steps'][-1]['done'] if x['steps'] else x['last']) - s['at']:.0f} ms  {x['text'][:60]}")
G = []
if len(a) > 1:
    E = [json.loads(l) for f in glob.glob(a[1] + "/events*.jsonl") for l in open(f)]; skew = json.load(open(a[1] + "/clock.json"))["skew_ms"] if glob.glob(a[1] + "/clock.json") else 0.0
    for e in E:
        if e.get("lane") == "gpu": n = (e.get("m") or {}).get("ntok", 0); k = "V" if e["n"] == "gpu.vision_encoder" else None if e["n"] != "gpu.llm_forward" else "A" if n <= 8 else "P" if n > 1000 else "t"; k and G.append((e["t0"] / 1e6 - skew - off, e["t1"] / 1e6 - skew - off, k))
MS = 5; start = t0 + opt("from", S and S[0]["at"] - t0 - 20 or 0); span = opt("span", 500); N = int(span / MS)
def lane(n, b):
    r = [" "] * N
    for x, y, c in b:
        i, j = round((x - start) / MS), round((y - start) / MS)
        for k in range(max(i, 0), min(max(j, i + 1), N)): r[k] = c
    print(f"{n:13s}" + "".join(r).rstrip())
lab, ax = [" "] * (N + 4), ["."] * N
for x in range(0, int(span), 100):
    ax[x // MS] = "|"
    for k, c in enumerate(str(x)): lab[x // MS + k] = c
print("\n" + " " * 13 + "".join(lab).rstrip() + " ms\n" + " " * 13 + "".join(ax))
lane("sentence", [(s["at"], s["at"] + 5, "S") for s in S]); lane("Mac capture", [(f["t"], f["ready"], "c") for f in F.values()]); half = rtt / 2
lane("network up", [(f["ready"], T_["got"] - off, ">") for f in F.values() for T_ in T.values() if T_["frame"] == f["frame"]] + [(f["ready"], f["ready"] + half, ">") for f in F.values()] + [(s["at"], s["at"] + half, "s") for s in S])
if G: lane("GPU  V", [g for g in G if g[2] == "V"]); lane("GPU  P/t/A", [g for g in G if g[2] != "V"])
else: lane("server V+P", [(t["got"] - off, t["first"] - off, "P") for t in T.values() if t["got"]]); lane("server A", [(t["first"] - off, t["end"] - off, "A") for t in T.values()])
lane("network down", [(t["first"] - off, t["end"] - off + half, "<") for t in T.values()]); lane("Mac acts", [(s["got"], s["done"], "X") for x in real for s in x["steps"]])
