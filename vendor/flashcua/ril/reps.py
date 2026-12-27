"""Good or bad, per server: valid programs, first bad step, and the checker's first report."""
from pathlib import Path
import json, re, sys
R = f"{Path(__file__).resolve().parent}/out/runs/"
for r in sys.argv[1:]:
    try: g = json.load(open(R + r + "/client.json"))["requests"]
    except Exception as e: print(r, "no result", e); continue
    bad = [(a["episode"], a["step"]) for a in g if not ("«" in a["reply"] and "»" in a["reply"]) or a["usage"]["completion_tokens"] > 250]
    log = [l for l in open(R + r + "/server.log", errors="ignore") if l.startswith("NANCHECK") or " NANCHECK {" in l]; first = next((i for i, l in enumerate(log) if "BAD" in l), None)
    import statistics as st
    print(f"{r}: {'GOOD' if not bad else 'BAD '} {len(g) - len(bad)}/{len(g)} valid, first bad {bad[:1]}, median action {st.median((a['t_done'] - a['t_send']) / (1e6 if a['t_done'] > 1e12 else 1e-3) for a in g):.1f} | checks {len(log)}")
    if first is not None:
        for l in log[max(0, first - 4):first + 3]: print("     ", l.strip()[:420])
