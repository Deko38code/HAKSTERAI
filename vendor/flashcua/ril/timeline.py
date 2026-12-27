#!/usr/bin/env python3
"""When each step before the GPU starts and ends, median ms after the client sends:  python ril/timeline.py run1 run2 ..."""
import bisect, json, statistics as st, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "kit" / "rt_bench"))
import build_dashboard as b
NAMES = ["api.http_recv_body", "api.json_parse_validate", "api.media_dispatch", "api.frame_delta", "api.image_decode", "api.chat_template",
         "api.tokenize", "api.await_media", "api.process_for_engine", "mm.fast_image_preprocess", "mm.apply_prompt_updates",
         "api.pre_generate", "api.process_inputs", "api.encode_send_request", "engine.preprocess_add_request", "engine.schedule",
         "worker.state_update", "worker.prepare_inputs", "worker.attn_metadata", "gpu.vision_encoder"]
out = {}
for n in sys.argv[1:]:
    run = HERE / "out" / "runs" / n
    evs = b.load_events(run); c = json.loads((run / "client.json").read_text())
    t0s = [e["t0"] for e in evs]
    rows = {k: ([], []) for k in NAMES}
    for r in c["requests"][5:]:
        lo = bisect.bisect_left(t0s, r["t_send"] - 500_000); hi = bisect.bisect_right(t0s, r["t_first_token"])
        seen = set()
        for e in evs[lo:hi]:
            if e["n"] in rows and e["n"] not in seen:
                seen.add(e["n"]); rows[e["n"]][0].append((e["t0"] - r["t_send"]) / 1e6); rows[e["n"]][1].append((e["t1"] - e["t0"]) / 1e6)
    out[n] = rows
print(f"{'step':32s}" + "".join(f"{n[:18]:>22s}" for n in out))
print(f"{'':32s}" + "".join(f"{'start   lasts':>22s}" for _ in out))
for k in NAMES:
    cells = []
    for n, rows in out.items():
        s, d = rows[k]
        cells.append(f"{st.median(s):12.2f} {st.median(d):7.2f}  " if s else f"{'-':>22s}")
    print(f"{k:32s}" + "".join(cells))
gs = {n: rows["gpu.vision_encoder"][0] for n, rows in out.items()}
print(f"{'GPU work starts: median':32s}" + "".join(f"{st.median(v):12.2f}{'':10s}" for v in gs.values()))
print(f"{'GPU work starts: 90th pct':32s}" + "".join(f"{sorted(v)[int(len(v) * .9)]:12.2f}{'':10s}" for v in gs.values()))
