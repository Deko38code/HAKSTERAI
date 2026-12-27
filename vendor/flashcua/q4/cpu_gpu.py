"""Decode steps from the light event log (no torch profiler): the period, the GPU's busy and idle time, the CPU's work.   python3 q4/cpu_gpu.py <run>"""
from pathlib import Path
import glob, json, statistics as st, sys
for run in sys.argv[1:]:
    best = max(glob.glob(f"{Path(__file__).resolve().parent}/out/{run}/events.*.jsonl"), key=lambda f: open(f).read().count("gpu.llm_forward"))
    E = [json.loads(l) for l in open(best)]; by = {}
    for e in E: by.setdefault((e["n"], e.get("lane")), []).append(e)
    g = lambda n, lane="gpu": sorted(by.get((n, lane), []), key=lambda e: e["t0"])
    F, S, D, M = g("gpu.llm_forward"), g("gpu.logits_sample"), g("gpu.drafter"), g("gpu.embed_merge"); ms = 1e-6
    ex, sm = g("engine.execute_model", "cpu"), g("engine.sample_tokens", "cpu"); n = min(len(F), len(S), len(D), len(M)); rows = []
    for i in range(n - 1):
        per = (F[i + 1]["t0"] - F[i]["t0"]) * ms; fwd = (F[i]["t1"] - F[i]["t0"]) * ms
        if fwd > 5 or (F[i + 1]["t1"] - F[i + 1]["t0"]) * ms > 5 or per > 12: continue
        spans = sorted((e["t0"], e["t1"]) for e in (F[i], S[i], D[i], M[i + 1])); busy, end = 0, F[i]["t0"]
        for a, b in spans: busy += max(0, b - max(a, end)); end = max(end, b)
        rows.append((per, busy * ms, per - busy * ms, fwd, (S[i]["t1"] - S[i]["t0"]) * ms, (D[i]["t1"] - D[i]["t0"]) * ms))
    med = lambda k: st.median(r[k] for r in rows); q = sorted(r[2] for r in rows)
    print(f"{run}: {len(rows)} decode steps | period {med(0):.2f} ms = GPU busy {med(1):.2f} + idle {med(2):.2f} (p25 {q[len(q) // 4]:.2f}, p75 {q[3 * len(q) // 4]:.2f}) | forward {med(3):.2f}, sampling {med(4):.2f}, drafter {med(5):.2f}")
    d = lambda n: [(e["t1"] - e["t0"]) * ms for e in by.get((n, "cpu"), [])]; dec = [x for x in d("engine.execute_model") if x < 5]
    print("   CPU per decode step (ms): " + ", ".join(f"{k.split('.')[1]} {st.median([x for x in d(k) if x < 5] or [0]):.2f}" for k in ("engine.schedule", "engine.execute_model", "engine.sample_tokens", "engine.wait_output", "engine.update_from_output", "engine.encode_send_output")))
