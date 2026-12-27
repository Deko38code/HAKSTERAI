"""Copies of X2Streaming-ASR offset in time, merged into one append-only text by final.py's rule.   python asr/x2vote.py '<runs: offset in ms=name,...>' '<need>;<lead>[;<offsets>]' ..."""
import sys
from x2score import *
from final import write
ADD = .008


def cum(ev, full):
    out, at, w = [], 0, []
    for t, x in ev:
        j = full.find(x, at) if x else at; j = at if j < 0 else j; at = j + len(x); s = [clean(q) for q in full[:at].split()]; s = [q for q in s if q]
        if not out or s != out[-1][1]: out.append((t, s))
    return out


def job2(a):
    words, st, cf = a; r = [clean(w[0]) for w in words]; out = []
    for need, lead, ph in cf: C, T = write({k: s for k, s in st.items() if ph is None or k[0] in ph}, {0: 1}, need, lead); out.append((" ".join(C), [T[j] + ADD - words[i][2] for i, j in edits(r, C)[1]], len(r)))
    return out


if __name__ == "__main__":
    runs = {int(x.split("=")[0]): {(r[0], r[1]): r for r in json.load(open(O / f"{x.split('=')[1]}.json"))} for x in sys.argv[1].split(",")}; cf = [(float(c.split(";")[0]), float(c.split(";")[1]), [int(x) for x in c.split(";")[2].split(",")] if c.count(";") > 1 else None) for c in sys.argv[2:]]; S = [s for s in SETS if any(k[0] == s for k in runs[0])]; R = {}
    with Pool(32) as pool:
        for s in S: M = json.load(open(O / f"{s}.json")); ks = [k for k in runs[0] if k[0] == s]; R[s] = [M[k[1]]["text"] for k in ks], pool.map(job2, [([w for w in M[k[1]]["words"] if clean(w[0])], {(p, 0): cum(q[k][2], q[k][3]) for p, q in runs.items()}, cf) for k in ks], chunksize=2)
    print(f"{'need; lead; copies':24s}" + "".join(f"{s:>25s}" for s in [*S, "average"]) + f"\n{'':24s}" + f"{'mean  p50  p90 <=40 errors':>25s}" * (len(S) + 1))
    for k, c in enumerate(sys.argv[2:]):
        rows = []
        for s in S: tx, o = R[s]; d = np.array([x for q in o for x in q[k][1]]) * 1e3; rows.append((d.mean(), np.median(d), np.percentile(d, 90), (d <= 40).sum() / sum(q[k][2] for q in o) * 100, wer(tx, [q[k][0] for q in o])))
        print(f"{c:24s}" + "".join(f"{m:6.0f}{a:5.0f}{b:5.0f}{x:4.0f}%{w:5.1f}" for m, a, b, x, w in [*rows, np.mean(rows, 0)]), flush=True)
