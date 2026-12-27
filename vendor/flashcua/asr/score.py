"""Word error rate and the delay of every word, from emit.py's tokens.   python asr/score.py <name> [--merge]
delay of a word = when the shown text has it right, in its place, for good - its acoustic end (forced alignment); words that end up wrong only count in the WER.
Single stream: one phase. Merged: all phases run side by side; every update shows the words most phases agree on (a word needs `need` votes to appear)."""
import argparse, collections, json, re
from multiprocessing import Pool
from pathlib import Path
import numpy as np
from whisper_normalizer.english import EnglishTextNormalizer
O = Path(__file__).resolve().parent / "out"; NORM = EnglishTextNormalizer()
PIECE = {v: k for k, v in json.load(open(O / "nemotron_tokenizer.json"))["model"]["vocab"].items()} if isinstance(json.load(open(O / "nemotron_tokenizer.json"))["model"]["vocab"], dict) else {i: v[0] for i, v in enumerate(json.load(open(O / "nemotron_tokenizer.json"))["model"]["vocab"])}
clean = lambda s: re.sub(r"[^a-z0-9']", "", s.lower())


def states(tok, t):
    """[(time, words)] after every token that changes the normalized words"""
    out, w = [], []
    for k, x in zip(tok, t):
        p = PIECE[int(k)]
        if p.startswith("▁") or not w: w = w + [clean(p)]
        else: w = w[:-1] + [w[-1] + clean(p)]
        s = [q for q in w if q]
        if not out or out[-1][1] != s: out.append((x, s))
    return out


def peeked(tok, fr, pt, pq, pn, t0, look, q1, q2, n1):
    """As states(), for text that also shows the model's guess of the word in progress: after every frame the committed tokens, then its best symbols other than blank up to the end
    of one word. q1: the least probability (among non-blank symbols) of a guess's first piece, q2: of its other pieces, n1: the least probability of not-blank for the first piece."""
    out, w, at = [], [], 0; add = lambda w, p: w + [clean(p)] if p.startswith("▁") or not w else w[:-1] + [w[-1] + clean(p)]
    for f in range(len(pt)):
        while at < len(tok) and fr[at] <= f: w = add(w, PIECE[int(tok[at])]); at += 1
        g, new, conf = w, 0, 1.0
        if pt[f, 0] >= 0 and (pn[f, 0] >= n1):
            for i in range(pt.shape[1]):
                p = PIECE[int(pt[f, i])]
                if p.startswith("▁") and clean(p):
                    new += 1
                    if new > 1 or i and not new: break
                    if i and g != w and clean("".join(PIECE[int(x)] for x in pt[f, :i])): break
                if pq[f, i] < (q1 if i == 0 else q2): break
                g = add(g, p)
        s = [q for q in g if q]
        if not out or out[-1][1] != s: out.append((0.08 * f + t0, s))
    return out


def edits(r, h):
    """(number of errors, [(i, j)] of equal words) of the best alignment"""
    n, m = len(r), len(h); d = np.zeros((n + 1, m + 1), int); d[:, 0] = range(n + 1); d[0] = range(m + 1)
    for i in range(1, n + 1):
        for j in range(1, m + 1): d[i, j] = min(d[i - 1, j - 1] + (r[i - 1] != h[j - 1]), d[i - 1, j] + 1, d[i, j - 1] + 1)
    i, j, eq = n, m, []
    while i and j:
        if d[i, j] == d[i - 1, j - 1] + (r[i - 1] != h[j - 1]): (eq.append((i - 1, j - 1)) if r[i - 1] == h[j - 1] else None); i -= 1; j -= 1
        elif d[i, j] == d[i - 1, j] + 1: i -= 1
        else: j -= 1
    return d[n, m], eq


def settle(sh):
    """shown texts [(time, words)] -> final words and since when each has been right"""
    fin = sh[-1][1] if sh else []; since = [0.0] * len(fin)
    for j, w in enumerate(fin):
        for x, s in reversed(sh):
            if len(s) > j and s[j] == w: since[j] = x
            else: break
    return fin, since


def merge(st, need):
    """phases' states -> shown texts: word by word the one most of the still agreeing phases have"""
    ev = sorted((x, p, s) for p, q in enumerate(st) for x, s in q); cur = [[] for _ in st]; out, last = [], []
    for x, p, s in ev:
        cur[p] = s; alive, D = list(range(len(st))), []
        while True:
            j = len(D); c = [(cur[q][j], len(cur[q]) == j + 1, q) for q in alive if len(cur[q]) > j]
            if not c: break
            v = {w: sum(u == w or (l and w.startswith(u)) for u, l, _ in c) for w in {u for u, _, _ in c}}; b = max(v, key=lambda w: (v[w], j < len(last) and last[j] == w, len(w)))
            if v[b] < need: break
            D.append(b); alive = [q for q in alive if len(cur[q]) <= j or cur[q][j] == b or (len(cur[q]) == j + 1 and b.startswith(cur[q][j]))]
        if D != last: out.append((x, D)); last = D
    return out


def job(a):
    ref, text, st, need = a; sh = st[0] if need is None else merge(st, need); fin, since = settle(sh); r = [clean(w) for w, _, _ in ref]; e, eq = edits(r, fin); changes = sum(any(i < len(s1) and s0[i] != s1[i] and not s1[i].startswith(s0[i]) for i in range(len(s0))) or len(s1) < len(s0) for (_, s0), (_, s1) in zip(sh, sh[1:]))
    return e, len(r), [since[j] - ref[i][2] for i, j in eq], changes, " ".join(fin)


def wer(refs, hyps):
    e = n = 0
    for r, h in zip(refs, hyps): r, h = NORM(r).split(), NORM(h).split(); e += edits(r, h)[0]; n += len(r)
    return e / n * 100


if __name__ == "__main__":
    ap = argparse.ArgumentParser(); ap.add_argument("name"); ap.add_argument("--merge", default=""); ap.add_argument("--sets", default=""); ap.add_argument("--phases", default=""); a = ap.parse_args()
    z = np.load(O / f"{a.name}.npz"); z = {k: z[k] for k in z.files}; runs, utt = z["runs"], z["utt"]; R, K, F = z["run"], z["tok"], z["frame"]; cut = np.searchsorted(R, np.arange(len(runs) + 1)); meta = {s: json.load(open(O / f"{s}.json")) for s in {u.split(":")[0] for u in utt}}
    M = [meta[u.split(":")[0]][int(u.split(":")[1])] for u in utt]; S = [u.split(":")[0] for u in utt]; G = collections.defaultdict(dict)
    for i, (r, p, b, u) in enumerate(runs.tolist()):
        f = F[cut[i]: cut[i + 1]]; r = int(r); la = 0 if z.get('ft', False) else r; G[r, b, int(u)][int(p)] = states(K[cut[i]: cut[i + 1]], 0.08 * ((f // (la + 1) + 1) * (la + 1) - 1) + 0.0125 - 0.01 * p)
    ph = sorted({p for q in G.values() for p in q}); cfg = sorted({k[:2] for k in G}); need = [None] + [int(x) for x in a.merge.split(",") if x]
    print(f"{'set':11s} head bias  streams        WER   delay of a word (ms): mean   p10   p50   p90   p95   share before its end   revisions/utt")
    with Pool(16) as pool:
        for s in sorted(set(S)):
            us = [i for i in range(len(utt)) if S[i] == s]
            for r, b in cfg:
                for nd in need:
                    use = ph[:1] if nd is None else ([int(x) for x in a.phases.split(",")] if a.phases else ph)
                    o = pool.map(job, [([w for w in M[u]["words"] if clean(w[0])], M[u]["text"], [G[r, b, u][p] for p in use], nd) for u in us], chunksize=8); d = np.concatenate([np.array(x[2]) for x in o]) * 1e3
                    print(f"{s:11s} {r:4d} {b:4.1f}  {'one' if nd is None else f'{len(use)}, {nd} vote' + 's' * (nd > 1):12s} {wer([M[u]['text'] for u in us], [x[4] for x in o]):5.2f}%  {'':22s}{d.mean():6.0f}" + "".join(f"{np.percentile(d, q):6.0f}" for q in (10, 50, 90, 95)) + f"   {(d < 0).mean() * 100:6.1f} %   {np.mean([x[3] for x in o]):12.2f}", flush=True)
