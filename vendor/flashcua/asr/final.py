"""Only final text counts. The output is append-only: letters are added at the end and nothing written is ever changed or removed; what is wrong is an error for good.
Delay of a word: the moment its last letters are written (4 ms of compute included) - its acoustic end. A word is written when the streams that have it next weigh `need` of all their weight and
lead the second choice by `lead` of it; if half of the streams have already gone on to later words, the one most have is written.
python asr/final.py <fast run>+<original run> '<heads:weights, 999 = the original>;<need>;<lead>[;<phases>]' ..."""
import sys
from front import *
COMPUTE = .004; SETS = ("test_clean", "test_other", "voxpopuli", "spgispeech", "common_voice", "earnings22", "ami")


def write(st, W, need, lead):
    st = {k: q for k, q in st.items() if k[1] in W}; ev = sorted((x, k, s) for k, q in st.items() for x, s in q); K = list(st); cur = {k: [] for k in K}; off = {k: 0 for k in K}; ext = {k: [] for k in K}; full = sum(W[k[1]] for k in K); C, T, i = [], [], 0

    def put(w, t):
        for k in K:
            e = ext[k]; a = len(C) + off[k] if e else len(cur[k]); a += 0 if not e else 2 if len(e) > 1 and not same(e[0], w) and same(e[1], w) else 1; off[k] = a - len(C) - 1; ext[k] = cur[k][a:]
        C.append(w); T.append(t)
    while i < len(ev):
        t = ev[i][0]; new = {}
        while i < len(ev) and ev[i][0] <= t + 1e-6: new[ev[i][1]] = ev[i][2]; i += 1
        for k, s in new.items(): cur[k] = s; a = anchor(s, C, off[k]); off[k] = a - len(C); ext[k] = s[a:]
        while C:  # more letters of the word written last
            v = collections.Counter()
            for k in K:
                j = len(C) + off[k] - 1
                if 0 <= j < len(cur[k]) and len(cur[k][j]) > len(C[-1]) and cur[k][j].startswith(C[-1]): v[cur[k][j]] += W[k[1]]
            if not v or v.most_common(1)[0][1] < need * full: break
            C[-1] = v.most_common(1)[0][0]; T[-1] = t
        while True:
            v = collections.Counter()
            for k in K:
                if ext[k]: v[ext[k][0]] += W[k[1]]
            if not v: break
            top = v.most_common(2); w, g = top[0]; g2 = top[1][1] if len(top) > 1 else 0
            if not (g >= need * full and g - g2 >= lead * full) and sum(W[k[1]] for k in K if len(ext[k]) >= 2) * 2 < full: break
            put(w, t)
    while True:  # the end of the recording: what most of those that still have words say
        v = collections.Counter()
        for k in K:
            if ext[k]: v[ext[k][0]] += W[k[1]]
        if not v or v.most_common(1)[0][1] * 2 < full: break
        put(v.most_common(1)[0][0], ev[-1][0])
    return C, T


def job(a):
    words, st, cf = a; r = [clean(w) for w, _, _ in words]; out = []
    for W, need, lead, ph in cf: C, T = write({k: s for k, s in st.items() if k[0] in (ph or range(8))}, W, need, lead); out.append((" ".join(C), [T[j] + COMPUTE - words[i][2] for i, j in edits(r, C)[1]], len(r)))
    return out


if __name__ == "__main__":
    G, utt, M = load(sys.argv[1]); specs = sys.argv[2:]; cf = []
    for c in specs: q = c.split(";"); cf.append(({int(x.split(":")[0]): float(x.split(":")[1]) for x in q[0].split(",")}, float(q[1]), float(q[2]), [int(x) for x in q[3].split(",")] if len(q) > 3 else None))
    S = [s for s in SETS if any(u.startswith(s + ":") for u in utt)]; R = {}
    with Pool(64) as pool:
        for s in S: us = [i for i in range(len(utt)) if utt[i].startswith(s + ":")]; R[s] = us, pool.map(job, [([w for w in M[u]["words"] if clean(w[0])], G[u], cf) for u in us], chunksize=2)
    print(f"{'':36s}" + "".join(f"{s:>21s}" for s in [*S, 'average']) + f"\n{'streams; need; lead':36s}" + f"{'p50  p90 <=40  errors':>21s}" * (len(S) + 1))
    for k, c in enumerate(specs):
        row = []
        for s in S: us, o = R[s]; d = np.array([x for q in o for x in q[k][1]]) * 1e3; row.append((np.median(d), np.percentile(d, 90), (d <= 40).sum() / sum(q[k][2] for q in o) * 100, wer([M[u]["text"] for u in us], [q[k][0] for q in o])))
        print(f"{c:36s}" + "".join(f"{a:5.0f}{b:5.0f}{x:4.0f}%{w:6.1f}" for a, b, x, w in [*row, np.mean(row, 0)]), flush=True)
