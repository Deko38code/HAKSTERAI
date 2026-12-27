"""Client-side numbers of q4 runs: medians over the recorded steps; agreement of the programs with a reference run."""
import json, re, statistics as st, sys
from pathlib import Path
O = Path(__file__).resolve().parent / "out"; L = lambda n: json.loads((O / n / "client.json").read_text())["requests"]
prog = lambda t: (re.findall(r"«.*?»", t, re.S) or [None])[-1]
names = sys.argv[1:]; ref = {(r["episode"], r["step"]): r for r in L(names[0])}
print(f"{'run':16s} {'action':>7s} {'mean':>6s} {'first':>6s} {'tok/s':>6s} {'ms/tok':>6s} {'out':>4s} {'pre-warm':>8s} {'body KB':>7s} {'programs':>8s} {'=ref':>5s} {'same text':>9s} {'frame ms':>8s} {'ms/step':>7s} {'tok/step':>8s}")
for n in names:
    R = L(n); a = [(r["t_done"] - r["t_send"]) / 1e6 for r in R]; f = [(r["t_first_token"] - r["t_send"]) / 1e6 for r in R if r["t_first_token"]]
    d = [((r["token_times"][-1] - r["t_first_token"]) / 1e6, r["usage"]["completion_tokens"] - 1) for r in R if r["t_first_token"] and r["usage"]["completion_tokens"] > 8]
    ms = [x / y for x, y in d]; w = [r["prewarm_ms"] for r in R if r["prewarm_ms"]]; P = {(r["episode"], r["step"]): r for r in R}
    # one streamed chunk per decode step: the gaps between chunks are the step time
    g = [(b - a) / 1e6 for r in R for a, b in zip(r["token_times"], r["token_times"][1:])]; stp = st.median(g) if g else 0
    tps = sum(r["usage"]["completion_tokens"] - 1 for r in R) / max(1, sum(len(r["token_times"]) - 1 for r in R))
    p = sum(prog(r["reply"]) is not None for r in R); s = sum(prog(r["reply"]) is not None and prog(r["reply"]) == prog(ref[k]["reply"]) for k, r in P.items() if k in ref); t = sum(r["reply"] == ref[k]["reply"] for k, r in P.items() if k in ref)
    print(f"{n:16s} {st.median(a):7.1f} {st.mean(a):6.1f} {st.median(f):6.1f} {1e3 / st.median(ms):6.0f} {st.median(ms):6.2f} {st.median(r['usage']['completion_tokens'] for r in R):4.0f} {st.median(w) if w else 0:8.1f} {st.median(r['payload_bytes'] for r in R) / 1e3:7.0f} {p:4d}/{len(R)} {s:5d} {t:9d} {st.median(r['frame_prep_ms'] or 0 for r in R):8.1f} {stp:7.2f} {tps:8.2f}")
