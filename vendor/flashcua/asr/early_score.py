"""Earlybird under the same scoring as everything else, with and without its compute time."""
from score import *
E = json.load(open(O / "earlybird.json")); M = {s: json.load(open(O / f"{s}.json")) for s in ("test_clean", "test_other")}; ct = [u[3] for e in E for u in e[2]]; print(f"compute per 80 ms step, one CPU thread: median {np.median(ct) * 1e3:.0f} ms, p95 {np.percentile(ct, 95) * 1e3:.0f} ms")
print("set        compute counted   WER    delay of a word (ms): mean   p10   p50   p90   p95   share before its end   corrected words/word")
for s in M:
    for add in (0, 1):
        refs, hyps, d, ch, n = [], [], [], 0, 0
        for q, i, ups in E:
            if q != s: continue
            m = M[s][i]; sh = [(t + c * add, [x for x in (clean(w) for w in ws) if x]) for t, ws, _, c in ups]; fin, since = settle(sh); r = [w for w in m["words"] if clean(w[0])]; eq = edits([clean(w[0]) for w in r], fin)[1]; d += [since[j] - r[a][2] for a, j in eq]
            refs.append(m["text"]); hyps.append(" ".join(fin)); n += len(r); ch += sum(sum(1 for k in range(len(a)) if k >= len(b) or not b[k].startswith(a[k])) for (_, a), (_, b) in zip(sh, sh[1:]))
        d = np.array(d) * 1e3; print(f"{s:10s} {'yes' if add else 'no':15s} {wer(refs, hyps):5.2f}% {'':22s}{d.mean():6.0f}" + "".join(f"{np.percentile(d, q):6.0f}" for q in (10, 50, 90, 95)) + f"   {(d < 0).mean() * 100:6.1f} %   {ch / n:12.2f}")
