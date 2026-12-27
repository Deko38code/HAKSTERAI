"""Sweep of the rules for showing the guess of the word in progress.   python asr/peek.py <name>"""
import sys
from score import *
def one(a):
    ref, text, raw, rules, need = a; out = []
    for q1, q2, n1 in rules:
        st = [peeked(*x, 0, q1, q2, n1) if q1 is not None else states(x[0], 0.08 * x[1] + x[5]) for x in raw]; sh = st[0] if need is None else merge(st, need); fin, since = settle(sh); r = [clean(w) for w, _, _ in ref]; e, eq = edits(r, fin)
        ch = sum(sum(1 for i in range(len(s0)) if i >= len(s1) or not s1[i].startswith(s0[i])) for (_, s0), (_, s1) in zip(sh, sh[1:])); out.append((e, len(r), [since[j] - ref[i][2] for i, j in eq], ch))
    return out
if __name__ == "__main__":
    z = np.load(O / f"{sys.argv[1]}.npz"); z = {k: z[k] for k in z.files}; runs, utt, R = z["runs"], z["utt"], z["run"]; cut = np.searchsorted(R, np.arange(len(runs) + 1)); meta = {s: json.load(open(O / f"{s}.json")) for s in {u.split(":")[0] for u in utt}}; G = collections.defaultdict(dict)
    for i, (r, p, b, u) in enumerate(runs.tolist()): G[b, int(u)][int(p)] = (z["tok"][cut[i]: cut[i + 1]], z["frame"][cut[i]: cut[i + 1]], z["peek_tok"][z["peek_at"][i]: z["peek_at"][i + 1]], z["peek_q"][z["peek_at"][i]: z["peek_at"][i + 1]], z["peek_nb"][z["peek_at"][i]: z["peek_at"][i + 1]], 0.0125 - 0.01 * p)
    rules = [(None, 0, 0)] + [x for x in ((.3, .3, .02), (.5, .5, .005), (.5, .5, .02), (.5, .5, .05), (.7, .5, .02))]
    print("set        bias streams  guess shown if: piece 1 >=, others >=, not blank >=   errors   delay: mean  p10  p50  p90   before its end   corrected words/word")
    with Pool(24) as pool:
        for s in sorted({u.split(":")[0] for u in utt}):
            for b in sorted({k[0] for k in G}):
                for need in (None, 1, 2):
                    us = [i for i in range(len(utt)) if utt[i].startswith(s + ":")]; M = [meta[s][int(utt[u].split(":")[1])] for u in us]
                    o = pool.map(one, [([w for w in m["words"] if clean(w[0])], m["text"], [G[b, u][p] for p in (sorted(G[b, u]) if need else [0])], rules, need) for m, u in zip(M, us)], chunksize=4)
                    for k, (q1, q2, n1) in enumerate(rules):
                        d = np.concatenate([np.array(x[k][2]) for x in o]) * 1e3; n = sum(x[k][1] for x in o); print(f"{s:10s} {b:4.1f} {'one' if need is None else f'8, {need}':6s}  {'no guess' if q1 is None else f'{q1:.1f} {q2:.1f} {n1:.2f}':16s} {sum(x[k][0] for x in o) / n * 100:6.2f}%  {d.mean():6.0f}" + "".join(f"{np.percentile(d, q):5.0f}" for q in (10, 50, 90)) + f"  {(d < 0).mean() * 100:6.1f} %  {sum(x[k][3] for x in o) / n:6.2f}", flush=True)
