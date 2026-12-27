"""Ordinary steps: from the vision encoder's end to the first token, split into GPU work, GPU gaps and CPU."""
from pathlib import Path
import glob, json, os, statistics as st, sys
R = f"{Path(__file__).resolve().parent}/out/runs/"
for run in sys.argv[1:]:
    f = max(glob.glob(R + run + "/events.*.jsonl"), key=lambda p: (os.path.getsize(p) > 3e6, os.path.getmtime(p)))
    ev = [e for e in map(json.loads, open(f)) if "t0" in e and "n" in e]; ev.sort(key=lambda e: e["t0"]); d = lambda e: (e["t1"] - e["t0"]) / 1e6
    gpu = [e for e in ev if e.get("lane") == "gpu"]; out = []
    for i, e in enumerate(gpu):
        if e["n"] == "gpu.vision_encoder" and d(e) > 8:
            nx = [x for x in gpu[i + 1:i + 12]]; fw = next((x for x in nx if x["n"] == "gpu.llm_forward" and x["m"]["npad"] >= 1500), None)
            if not fw: continue
            mid = [x for x in nx if x["t0"] < fw["t0"]]; ls = next((x for x in nx if x["n"] == "gpu.logits_sample" and x["t0"] >= fw["t0"]), None)
            w = next((x for x in ev if x["n"] == "worker.wait_gpu_output" and x["t1"] > ls["t1"]), None) if ls else None
            enc_l = [x for x in ev if x["n"] == "gpu.vision_encoder.launch" and x["t0"] < e["t1"]][-1]
            out.append(dict(enc_launch_to_gpu=(e["t0"] - enc_l["t0"]) / 1e6, encoder=d(e), gap_to_merge=(mid[0]["t0"] - e["t1"]) / 1e6 if mid else 0, merge=sum(map(d, mid)), gap_to_forward=(fw["t0"] - (mid[-1]["t1"] if mid else e["t1"])) / 1e6, forward=d(fw), gap_to_sample=(ls["t0"] - fw["t1"]) / 1e6, sample=d(ls), to_host=(w["t1"] - ls["t1"]) / 1e6 if w else None))
    print(run, len(out), {k: round(st.median([o[k] for o in out if o[k] is not None]), 2) for k in out[0]})
