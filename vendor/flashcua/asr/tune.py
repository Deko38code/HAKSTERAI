"""How to show the text with the original model (4 copies) having the final say: which early heads, and how much agreement before a word appears. Delays include 4 ms of compute.
python asr/tune.py <fast run>+<original run> '<early heads:weights>;<votes a word needs>[;<weight of the original's copies>]' ..."""
import sys
from front import *
COMPUTE = .004; BP = (0, 2, 4, 6)


def job(a):
    words, st, cf = a; r = [clean(w) for w, _, _ in words]; out = []
    for early, need, bw in cf:
        s = {q: x for q, x in st.items() if q[1] in early or (q[1] == 999 and q[0] in BP)}; full = sum(bw if k[1] == 999 else early[k[1]] for k in s); sh = show(s, {999: bw}, early, need / full); fin, since = settle(sh); eq = edits(r, fin)[1]
        out.append((" ".join(fin), [since[j] + COMPUTE - words[i][2] for i, j in eq], len(r), sum(sum(1 for k in range(len(x)) if k >= len(y) or not y[k].startswith(x[k])) for (_, x), (_, y) in zip(sh, sh[1:]))))
    return out


def table(name, specs, pool, sets=None):
    G, utt, M = load(name); cf = [({int(x.split(":")[0]): float(x.split(":")[1]) for x in c.split(";")[0].split(",")}, float(c.split(";")[1]), float((c.split(";") + ["1"])[2])) for c in specs]; S = [s for s in ("test_clean", "test_other", "voxpopuli", "spgispeech", "common_voice", "earnings22", "ami") if any(u.startswith(s + ":") for u in utt)]; R = {}
    for s in S: us = [i for i in range(len(utt)) if utt[i].startswith(s + ":")]; R[s] = us, pool.map(job, [([w for w in M[u]["words"] if clean(w[0])], G[u], cf) for u in us], chunksize=2)
    print(f"{'':34s}" + "".join(f"{s:>22s}" for s in S) + f"{'average':>22s}\n{'early heads; votes':34s}" + f"{'p50  p75 <=40ms  WER':>22s}" * (len(S) + 1))
    for k, c in enumerate(specs):
        row = []
        for s in S: us, o = R[s]; d = np.array([x for q in o for x in q[k][1]]) * 1e3; n = sum(q[k][2] for q in o); row.append((np.median(d), np.percentile(d, 75), (d <= 40).sum() / n * 100, wer([M[u]["text"] for u in us], [q[k][0] for q in o]), sum(q[k][3] for q in o) / n))
        av = np.mean(row, 0); print(f"{c:34s}" + "".join(f"{a:6.0f}{b:5.0f}{x:5.0f}%{w:5.1f}" for a, b, x, w, _ in [*row, av]) + f"   corrected words/word {av[4]:.2f}", flush=True)


if __name__ == "__main__":
    with Pool(64) as pool: table(sys.argv[1], sys.argv[2:], pool)
