"""Delay and errors of the running server on the long recordings, by the client's wall clock.   python asr/longscore.py"""
from x2score import *
rows = []; print(f"{'recording':14s}{'words':>6s}  errors   delay of a final word at the client (ms): mean   p10   p50   p75   p90   within 40 ms   without the network: p50   within 40 ms   network there and back")
for s in ("test_clean", "spgispeech", "earnings22", "ami", "common_voice"):
    p = O / f"live_{s}.json"
    if not p.exists(): continue
    r = json.load(open(p)); M = json.load(open(O / f"long_{s}.json"))[0]; w = [x for x in M["words"] if clean(x[0])]; d = np.array(one((w, [(t, x) for t, x, _ in r["ev"]], 0.0, None))) * 1e3; e = wer([M["text"]], ["".join(x for _, x, _ in r["ev"])]); n = r["rtt"] * 1e3
    rows.append([e, d.mean(), *np.percentile(d, (10, 50, 75, 90)), (d <= 40).sum() / len(w) * 100, np.median(d) - n, (d - n <= 40).sum() / len(w) * 100, n]); q = rows[-1]; print(f"{s:14s}{len(w):6d} {q[0]:6.2f}% {'':40s}" + "".join(f"{x:6.0f}" for x in q[1:6]) + f"   {q[6]:5.1f} % {'':24s}{q[7]:6.0f}   {q[8]:5.1f} %   {q[9]:6.0f}")
q = np.mean(rows, 0); print(f"{'average':20s} {q[0]:6.2f}% {'':40s}" + "".join(f"{x:6.0f}" for x in q[1:6]) + f"   {q[6]:5.1f} % {'':24s}{q[7]:6.0f}   {q[8]:5.1f} %   {q[9]:6.0f}")
