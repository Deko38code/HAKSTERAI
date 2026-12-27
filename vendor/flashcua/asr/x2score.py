"""Final text only, for models that write text and never change it.   python asr/x2score.py <name> [ms to add to every moment]
[(set, utterance, [(moment, text written)], whole text)]; a word's delay: the moment its last letters were written - its acoustic end."""
import sys
from front import *
SETS = ("test_clean", "test_other", "voxpopuli", "spgispeech", "common_voice", "earnings22", "ami")


def words_at(ev, full=None):
    """written pieces -> words and the moment of each one's last letters (full: the whole text, where the pieces came without the spaces around them)"""
    W, T = [], []
    if full is not None:
        at, e2 = 0, []
        for t, x in ev:
            j = full.find(x, at) if x else at
            if j < 0: j = at
            e2.append((t, full[at:j] + x)); at = j + len(x)
        ev = e2
    for t, x in ev:
        for i, q in enumerate(re.split(r"(\s+)", x)):
            if not q: continue
            if q.isspace(): W.append(""); T.append(t); continue
            if not W: W.append(""); T.append(t)
            if clean(q): W[-1] += clean(q); T[-1] = t
    k = [i for i, w in enumerate(W) if w]; return [W[i] for i in k], [T[i] for i in k]


def one(a):
    words, ev, add, full = a; W, T = words_at(ev, full); return [T[j] + add - words[i][2] for i, j in edits([clean(w[0]) for w in words], W)[1]]


def table(R, add=0.0):
    rows = []; print(f"{'set':14s}{'words':>7s}  errors   delay of a final word (ms): mean   p10   p50   p75   p90   p95   final, right and within 40 ms")
    with Pool(32) as pool:
        for s in [s for s in SETS if any(r[0] == s for r in R)]:
            M = json.load(open(O / f"{s}.json")); q = [r for r in R if r[0] == s]; w = [[x for x in M[r[1]]["words"] if clean(x[0])] for r in q]; d = np.array([x for l in pool.map(one, [(a, r[2], add, r[3]) for a, r in zip(w, q)]) for x in l]) * 1e3; n = sum(map(len, w))
            rows.append([wer([M[r[1]]["text"] for r in q], [r[3] for r in q]), d.mean(), *np.percentile(d, (10, 50, 75, 90, 95)), (d <= 40).sum() / n * 100]); print(f"{s:14s}{n:7d} {rows[-1][0]:6.2f}% {'':25s}" + "".join(f"{x:6.0f}" for x in rows[-1][1:7]) + f"   {rows[-1][7]:6.1f} %", flush=True)
    a = np.mean(rows, 0); print(f"{'average':21s} {a[0]:6.2f}% {'':25s}" + "".join(f"{x:6.0f}" for x in a[1:7]) + f"   {a[7]:6.1f} %"); return rows


if __name__ == "__main__": R = json.load(open(O / f"{sys.argv[1]}.json")); table([[*r[:3], "".join(x for _, x in r[2])] if "live" in sys.argv[1] else r for r in R], float(sys.argv[2]) / 1e3 if len(sys.argv) > 2 else 0.0); sys.exit()
if 0: table(json.load(open(O / f"{sys.argv[1]}.json")), float(sys.argv[2]) / 1e3 if len(sys.argv) > 2 else 0.0)
