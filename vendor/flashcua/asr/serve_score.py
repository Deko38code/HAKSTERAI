"""Delays and errors of the live system, from the moments serve.py stamped on its texts.   python asr/serve_score.py <name>"""
import sys
from front import *
R = json.load(open(O / f"{sys.argv[1]}.json")); A = []
print(f"{'set':14s}{'words':>6s}  errors   delay of a word after its end (ms): p10   p25   p50   p75   p90   p95   within 40 ms")
for s in dict.fromkeys(r[0] for r in R):
    M = json.load(open(O / f"{s}.json")); refs, hy, d, n = [], [], [], 0
    for q, i, sh in R:
        if q != s: continue
        w = [x for x in M[i]["words"] if clean(x[0])]; fin, since = settle([(t, x) for t, x in sh]); d += [since[j] - w[k][2] for k, j in edits([clean(x[0]) for x in w], fin)[1]]; n += len(w); refs.append(M[i]["text"]); hy.append(" ".join(fin))
    d = np.array(d) * 1e3; e = wer(refs, hy); A.append([e, *np.percentile(d, (10, 25, 50, 75, 90, 95)), (d <= 40).sum() / n * 100]); print(f"{s:14s}{n:6d} {e:6.2f}% {'':34s}" + "".join(f"{x:6.0f}" for x in A[-1][1:7]) + f"   {A[-1][7]:6.1f} %")
a = np.mean(A, 0); print(f"{'average':20s} {a[0]:6.2f}% {'':34s}" + "".join(f"{x:6.0f}" for x in a[1:7]) + f"   {a[7]:6.1f} %")
