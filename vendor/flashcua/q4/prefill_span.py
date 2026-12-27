"""GPU time of the prefill passes by size, of the encoder and the decode steps, from the light event log.   python3 q4/prefill_span.py <runs>"""
from pathlib import Path
import glob, json, os, statistics as st, sys
for run in sys.argv[1:]:
    f = max(glob.glob(f"{Path(__file__).resolve().parent}/out/{run}/events.*.jsonl"), key=os.path.getsize); E = [json.loads(l) for l in open(f)]
    d = lambda e: (e["t1"] - e["t0"]) / 1e6; F = [e for e in E if e["n"] == "gpu.llm_forward" and e.get("lane") == "gpu"]; q = lambda v: f"{st.median(v):6.2f} (p25 {sorted(v)[len(v) // 4]:.2f}, p75 {sorted(v)[3 * len(v) // 4]:.2f}, {len(v)} passes)" if v else "-"
    print(f"{run}: 2,000-2,200 tokens {q([d(e) for e in F if 2000 <= e['m']['ntok'] <= 2200])} | 7-200 tokens {q([d(e) for e in F if 6 < e['m']['ntok'] <= 200 and d(e) < 60])} | encoder {q([d(e) for e in E if e['n'] == 'gpu.vision_encoder' and e.get('lane') == 'gpu'])} | decode forward {st.median(d(e) for e in F if e['m']['ntok'] == 6):.2f}")
