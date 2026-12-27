#!/usr/bin/env python3
"""Where one action's time goes, per run in ril/out/runs, from the server's spans and the client's clock (one machine,
one clock). Stages follow each other on the request's critical path and add up to the action; medians and means over
all steps, with the steps that re-read a folded history (several prefill passes) also split out.
    python ril/breakdown.py run1 run2 ..."""
import bisect, json, statistics as st, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "kit" / "rt_bench"))
import build_dashboard as b
ST = ["network: request body", "JSON parse + validation", "frame decode", "template, tokenize, build request", "hand-off to the engine + scheduling",
      "vision encoder", "prefill (incl. first token)", "first token back to client", "decode"]
def rows(n):
    run = HERE / "out" / "runs" / n; evs = b.load_events(run); c = json.loads((run / "client.json").read_text()); t0s = [e["t0"] for e in evs]; out = []
    for r in c["requests"]:
        s, f, d = r["t_send"], r["t_first_token"], r["t_done"]
        w = evs[bisect.bisect_left(t0s, s - 200_000):bisect.bisect_right(t0s, f)]
        one = lambda k: next((e for e in w if e["n"] == k), None)
        fw = [e for e in w if e["n"] == "gpu.llm_forward" and (e.get("m") or {}).get("ntok", 0) > 64 and s <= e["t1"] <= f]
        recv, parse, fr, snd, enc = map(one, ("api.http_recv_body", "api.json_parse_validate", "api.frame_delta", "api.encode_send_request", "gpu.vision_encoder"))
        if not (recv and parse and snd and fw): continue
        fr_end = fr["t1"] if fr else parse["t1"]
        gpu0 = min([fw[0]["t0"]] + ([enc["t0"]] if enc else []))          # the GPU starts working on this request
        send = min(snd["t1"], gpu0)
        encms = (min(enc["t1"], d) - enc["t0"]) if enc else 0
        pend = fw[-1]["t1"]                                              # the last prefill pass ends
        marks = [s, recv["t1"], parse["t1"], min(fr_end, gpu0), send, gpu0]
        v = [(y - x) / 1e6 for x, y in zip(marks, marks[1:])]
        v += [encms / 1e6, (pend - gpu0 - encms) / 1e6, (f - pend) / 1e6, (d - f) / 1e6]
        out.append((len(fw) > 1, v, (d - s) / 1e6, (f - s) / 1e6, sum((e.get("m") or {}).get("ntok", 0) for e in fw), (r["usage"] or {}).get("completion_tokens", 0), r.get("frame_prep_ms") or 0, r["payload_bytes"] / 1e3))
    return out
R = {n: rows(n) for n in sys.argv[1:]}
def table(title, keep):
    print(f"\n{title}\n{'ms per action (median)':40s}" + "".join(f"{n[:20]:>22s}" for n in R))
    S = {n: [x for x in r if keep(x)] for n, r in R.items()}; m = lambda xs: st.median(xs) if xs else float("nan")
    for i, k in enumerate(ST): print(f"{k:40s}" + "".join(f"{m([x[1][i] for x in r]):22.1f}" for r in S.values()))
    print(f"{'= before the GPU starts (sum of first 5)':40s}" + "".join(f"{m([sum(x[1][:5]) for x in r]):22.1f}" for r in S.values()))
    print(f"{'= first token':40s}" + "".join(f"{m([x[3] for x in r]):22.1f}" for r in S.values()))
    print(f"{'= action: median / mean':40s}" + "".join(f"{m([x[2] for x in r]):13.1f} /{(st.mean([x[2] for x in r]) if r else float('nan')):7.1f}" for r in S.values()))
    print(f"{'stages add up to the action within':40s}" + "".join(f"{max([abs(sum(x[1]) - x[2]) for x in r] or [0]):22.2f}" for r in S.values()))
    print(f"{'tokens prefilled / prefill tokens per s':40s}" + "".join(f"{m([x[4] for x in r]):10.0f} /{m([x[4] / x[1][6] * 1e3 for x in r]):10.0f}" for r in S.values()))
    print(f"{'reply tokens / decode tokens per s':40s}" + "".join(f"{m([x[5] for x in r]):10.0f} /{m([(x[5] - 1) / x[1][8] * 1e3 for x in r]):10.0f}" for r in S.values()))
    print(f"{'client: frame encode ms / body KB':40s}" + "".join(f"{m([x[6] for x in r]):10.1f} /{m([x[7] for x in r]):10.0f}" for r in S.values()))
    print(f"{'steps':40s}" + "".join(f"{len(r):22d}" for r in S.values()))
table("ALL STEPS", lambda x: True); table("ORDINARY STEPS (one prefill pass)", lambda x: not x[0]); table("FOLD STEPS (history re-read, several passes)", lambda x: x[0])
