"""The shown text from all heads and phases: settled words by vote of the late heads, then the early heads' words that follow, by weighted vote. An early stream that went wrong
before is re-anchored at every change: its words count from where its recent words match the end of the settled text.
python asr/front.py <name> '<late heads:weights>;<early heads:weights>;<least share of the votes>;<phases>' ..."""
import sys
from score import *
same = lambda a, b: a == b or (len(a) > 1 and b.startswith(a)) or (len(b) > 1 and a.startswith(b))


def anchor(H, C, off):
    """how many of H's words are already in C"""
    n, best = len(C) + off, None
    if not C: return 0
    for k in range(max(0, n - 3), min(len(H), n + 3) + 1):
        s = sum(w for i, w in enumerate((1, .8, .6, .5), 1) if i <= len(C) and k >= i and same(H[k - i], C[-i]))
        if best is None or (s, -abs(k - n)) > best[:2]: best = (s, -abs(k - n), k)
    return min(len(H), n) if best is None else best[2]


def vote(c, keep, least, full):
    """c: [(words, weight)]: word after word the one with the largest weight, while it has `least` of the full weight"""
    D, alive = [], c
    while True:
        j = len(D); v = {}
        for w, g in alive:
            if len(w) > j: v[w[j]] = v.get(w[j], 0) + g
        if not v: return D
        for u in list(v): v[u] += sum(g for w, g in alive if len(w) == j + 1 and w[j] != u and len(w[j]) > 1 and u.startswith(w[j]))
        b = max(v, key=lambda u: v[u] * (1.15 if j < len(keep) and keep[j] == u else 1))
        if v[b] < least * full: return D
        D.append(b); alive = [(w, g) for w, g in alive if len(w) <= j or w[j] == b or (len(w) == j + 1 and b.startswith(w[j]))]


class Show:
    """The shown text of many streams. late: {head: weight}, the heads whose words settle the text; early: {head: weight}, heads that only add to the words after it.
    A word is settled, for good, once half of the late streams have gone on to the word after it: the one most of them have. All streams are then read from there on.
    A word after the settled ones is shown when the streams that have it weigh `least` of all."""

    def __init__(self, keys, late, early, least):
        self.W = {**early, **late}; self.late, self.least = late, least; self.K = [k for k in keys if k[1] in self.W]; self.L = [k for k in self.K if k[1] in late]; self.full = sum(self.W[k[1]] for k in self.K)
        self.cur = {k: [] for k in self.K}; self.off = {k: 0 for k in self.K}; self.ext = {k: [] for k in self.K}; self.C, self.last = [], []

    def update(self, new):
        """new: {stream: its words} -> the shown words"""
        C, cur, off, ext, last = self.C, self.cur, self.off, self.ext, self.last
        for k, s in new.items(): cur[k] = s; a = anchor(s, C, off[k]); off[k] = a - len(C); ext[k] = s[a:]
        while sum(len(ext[k]) >= 2 for k in self.L) * 2 >= len(self.L) > 0:
            v = collections.Counter()
            for k in self.L:
                if ext[k]: v[ext[k][0]] += self.late[k[1]] * (1 if len(ext[k]) > 1 else .5)
            w = max(v, key=lambda w: (v[w], len(last) >= len(C) + 1 and last[len(C)] == w))
            for k in self.K:  # past the settled word: the stream's same word, one later if it has an extra one before, or its own version of it
                e = ext[k]; a = len(C) + off[k] if e else len(cur[k]); a += 0 if not e else 2 if len(e) > 1 and not same(e[0], w) and same(e[1], w) else 1; off[k] = a - len(C) - 1; ext[k] = cur[k][a:]
            C.append(w)
        self.last = C + vote([(ext[k], self.W[k[1]]) for k in self.K if ext[k]], last[len(C):], self.least, self.full); return self.last


def show(st, late, early, least):
    """{(phase, head): states} -> shown texts [(time, words)]"""
    S = Show(st, late, early, least); ev = sorted((x, k, s) for k in S.K for x, s in st[k]); out, last, i = [], [], 0
    while i < len(ev):
        t = ev[i][0]; new = {}
        while i < len(ev) and ev[i][0] <= t + 1e-6: new[ev[i][1]] = ev[i][2]; i += 1
        D = S.update(new)
        if D != last: out.append((t, list(D))); last = list(D)
    return out


def one(a):
    words, st, cfgs = a; r = [clean(w) for w, _, _ in words]; out = []
    for late, early, least, ph in cfgs:
        sh = show({k: s for k, s in st.items() if k[0] in ph}, late, early, least); fin, since = settle(sh); eq = edits(r, fin)[1]
        out.append((" ".join(fin), [(i, since[j] - words[i][2]) for i, j in eq], sum(sum(1 for k in range(len(x)) if k >= len(y) or not y[k].startswith(x[k])) for (_, x), (_, y) in zip(sh, sh[1:])), len(r)))
    return out


def load(name, bias=0.0):
    """<run>, or <run>+<run of the original model on the same utterances>: that one is head 999"""
    G = collections.defaultdict(dict); ids = None
    for q, nm in enumerate(name.split("+")):
        z = np.load(O / f"{nm}.npz"); z = {k: z[k] for k in z.files}; runs, utt, R = z["runs"], z["utt"], z["run"]; cut = np.searchsorted(R, np.arange(len(runs) + 1)); ids = ids or {str(u): i for i, u in enumerate(utt)}; keep = utt if q == 0 else keep
        for i, (h, p, b, u) in enumerate(runs.tolist()):
            if b == bias: G[ids[str(utt[int(u)])]][int(p), 999 if q else int(h)] = states(z["tok"][cut[i]: cut[i + 1]], 0.08 * z["frame"][cut[i]: cut[i + 1]] + 0.0125 - 0.01 * p)
    meta = {s: json.load(open(O / f"{s}.json")) for s in {u.split(":")[0] for u in keep}}; return G, keep, {i: meta[u.split(":")[0]][int(u.split(":")[1])] for i, u in enumerate(keep)}


if __name__ == "__main__":
    G, utt, M = load(sys.argv[1]); P = sorted({k[0] for k in G[0]}); cf = []
    for c in sys.argv[2:]:
        q = c.split(";"); cf.append(({int(x.split(":")[0]): float(x.split(":")[1]) for x in q[0].split(",") if x}, {int(x.split(":")[0]): float(x.split(":")[1]) for x in q[1].split(",") if x}, float(q[2]), [int(x) for x in q[3].split(",")] if len(q) > 3 else P))
    print("set         WER     delay of a word (ms): mean   p10   p50   p75   p90   p95   within 40 ms   corrected words/word   late heads; early heads: weights; least share; phases")
    with Pool(48) as pool:
        for s in sorted({u.split(":")[0] for u in utt}):
            us = [i for i in range(len(utt)) if utt[i].startswith(s + ":")]; o = pool.map(one, [([w for w in M[u]["words"] if clean(w[0])], G[u], cf) for u in us], chunksize=2)
            for k, c in enumerate(sys.argv[2:]):
                d = np.array([x for q in o for _, x in q[k][1]]) * 1e3; n = sum(q[k][3] for q in o); print(f"{s:11s}{wer([M[u]['text'] for u in us], [q[k][0] for q in o]):5.2f}% {'':22s}{d.mean():6.0f}" + "".join(f"{np.percentile(d, q):6.0f}" for q in (10, 50, 75, 90, 95)) + f"   {(d <= 40).sum() / n * 100:6.1f} %   {sum(q[k][2] for q in o) / n:14.2f}         {c}", flush=True)
