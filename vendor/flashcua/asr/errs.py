import sys
from front import *
def ops(r, h):
    n, m = len(r), len(h); d = np.zeros((n + 1, m + 1), int); d[:, 0] = range(n + 1); d[0] = range(m + 1)
    for i in range(1, n + 1):
        for j in range(1, m + 1): d[i, j] = min(d[i - 1, j - 1] + (r[i - 1] != h[j - 1]), d[i - 1, j] + 1, d[i, j - 1] + 1)
    i, j, S, X, I = n, m, [], [], []
    while i or j:
        if i and j and d[i, j] == d[i - 1, j - 1] + (r[i - 1] != h[j - 1]): (S.append((r[i - 1], h[j - 1], i - 1, n)) if r[i - 1] != h[j - 1] else None); i -= 1; j -= 1
        elif i and d[i, j] == d[i - 1, j] + 1: X.append((r[i - 1], i - 1, n)); i -= 1
        else: I.append((h[j - 1], i, n)); j -= 1
    return S, X, I
G, utt, M = load(sys.argv[1])
for hd in [int(x) for x in sys.argv[2].split(",")]:
    S, X, I, n = [], [], [], 0; ph = min(k[0] for k in G[0])
    for u in range(len(utt)):
        r = [clean(w[0]) for w in M[u]["words"] if clean(w[0])]; h = G[u][ph, hd][-1][1] if G[u][ph, hd] else []; s, x, i = ops(r, h); S += s; X += x; I += i; n += len(r)
    end = lambda L: sum(p >= N - 2 for *_, p, N in L); print(f"head {hd}: {n} words, substituted {len(S) / n * 100:.1f} %, missing {len(X) / n * 100:.1f} %, extra {len(I) / n * 100:.1f} %; of these in an utterance's last 2 words: {end(S)}, {end(X)}, {end(I)}"); print("   ", S[:14]); print("   missing", [x[0] for x in X[:25]]); print("   extra", [x[0] for x in I[:25]])
    for u in range(3): print("   REF", " ".join(w[0] for w in M[u]["words"])[:230]); print("   HYP", " ".join(G[u][ph, hd][-1][1])[:230])
