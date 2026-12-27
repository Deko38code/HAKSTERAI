#!/usr/bin/env python3
"""Stage medians before the GPU for runs in ril/out/runs:  python ril/stages.py run1 run2 ..."""
import json, statistics as st, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "kit" / "rt_bench"))
import build_dashboard as b
GPU = ("gpu_enc", "gpu_fwd", "gpu_smp")
names = sys.argv[1:]
A, C = {}, {}
for n in names:
    d = HERE / "out" / "runs" / n
    try:
        A[n] = b.analyze(d); C[n] = json.loads((d / "client.json").read_text())
    except BaseException as ex:
        print(n, "not analyzed:", repr(ex)[:200])
keys, lab = [], {}
for a in A.values():
    for s in a["ttft_stages"]:
        if s["key"] not in keys: keys.append(s["key"])
        lab[s["key"]] = s.get("label", s["key"])
q = lambda xs, p: sorted(xs)[min(len(xs) - 1, int(len(xs) * p))]
print(f"{'stage (median ms per request)':46s}" + "".join(f"{n[:16]:>18s}" for n in A))
for k in keys:
    if k in GPU or k in ("eng_cpu", "out"): continue
    print(f"{lab[k][:46]:46s}" + "".join(f"{st.median(r['seg'].get(k, 0) for r in a['requests']):18.2f}" for a in A.values()))
pre = lambda r: sum(v for k, v in r["seg"].items() if k not in GPU and k not in ("eng_cpu", "out"))
print(f"{'TOTAL before the GPU: median':46s}" + "".join(f"{st.median(pre(r) for r in a['requests']):18.2f}" for a in A.values()))
print(f"{'TOTAL before the GPU: 90th percentile':46s}" + "".join(f"{q([pre(r) for r in a['requests']], .9):18.2f}" for a in A.values()))
print(f"{'TOTAL before the GPU: worst':46s}" + "".join(f"{max(pre(r) for r in a['requests']):18.2f}" for a in A.values()))
enc = lambda c: [r.get("frame_prep_ms") or 0 for r in c["requests"]]
print(f"{'client frame encode: median / p90':46s}" + "".join(f"{st.median(enc(c)):11.2f} /{q(enc(c), .9):5.1f}" for c in C.values()))
print(f"{'request body KB: median / p90':46s}" + "".join(f"{st.median(r['payload_bytes'] for r in c['requests']) / 1e3:11.0f} /{q([r['payload_bytes'] for r in c['requests']], .9) / 1e3:5.0f}" for c in C.values()))
print(f"{'time to first token: median':46s}" + "".join(f"{st.median((r['t_first_token'] - r['t_send']) / 1e6 for r in c['requests'] if r.get('t_first_token')):18.1f}" for c in C.values()))
