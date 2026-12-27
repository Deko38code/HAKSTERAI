"""X2Streaming-ASR through its authors' own streaming code: /out/<name>.json: for every utterance what it wrote and when (end of the 80 ms step, audio clock)."""
import argparse, json, sys, time
import numpy as np, torch
sys.path.insert(0, "/asr/x2/repo")
from models import build_model
from models.voxtral_asr.interleaved import generate_interleaved_adaptive_batch, generate_interleaved_offline_batch, _unwrap_voxtral_cg
ap = argparse.ArgumentParser(); ap.add_argument("--n", type=int, default=120); ap.add_argument("--sets", default="test_clean,test_other,voxpopuli,spgispeech,common_voice,earnings22,ami"); ap.add_argument("--name", default="x2"); ap.add_argument("--rows", type=int, default=16); ap.add_argument("--pads", default="0", help="ms of silence in front, one run each"); ap.add_argument("--thr", default="", help="emit when P(write) >= this, one run each"); ap.add_argument("--offline", type=int, default=0); a = ap.parse_args()
b = build_model("voxtral_asr"); w = b.load_for_inference("/v/X2Streaming-ASR-4B-1009", device="cuda:0", adaptive_latency=True, language_tag=dict(enabled=True, require_checkpoint_weights=True)); m, p = w["model"], w["processor"]; cg = _unwrap_voxtral_cg(m); cg._infer_language_id = 1; cg._infer_language_ids = None; m.eval(); t0 = time.time(); runs = [("", float(p), None) for p in a.pads.split(",")] + [("", 0.0, float(t)) for t in a.thr.split(",") if t] + ([("offline", 0.0, None)] if a.offline else [])
for kind, pad, thr in runs:
    out = []
    for s in a.sets.split(","):
        me = json.load(open(f"/v/ls/{s}.json")); au = np.load(f"/v/ls/{s}.npy", mmap_mode="r"); ids = [int(i) for i in np.random.default_rng(0).permutation(len(me))[: a.n]]; ids.sort(key=lambda i: me[i]["n"])
        x = [np.concatenate([np.zeros(int(pad * 16), np.float32), np.asarray(au[me[i]["at"]: me[i]["at"] + me[i]["n"]], np.float32) / 32768, np.zeros(8000, np.float32)]) for i in ids]
        r = generate_interleaved_offline_batch(m, p, x) if kind else generate_interleaved_adaptive_batch(m, p, x, batch_rows=a.rows, emit_word_prob_threshold=thr); out += [(s, i, [(e["time_s"] - pad / 1e3, e["text"]) for e in (q.get("emits") or [])], q["text"]) for i, q in zip(ids, r)]; json.dump(me, open(f"/out/{s}.json", "w"))
    nm = a.name + (kind and "_offline") + (f"_p{pad:.0f}" if len(a.pads.split(",")) > 1 and not kind and thr is None else "") + (f"_t{thr}" if thr else ""); json.dump(out, open(f"/out/{nm}.json", "w")); print(nm, f"{time.time() - t0:.0f} s, {torch.cuda.get_device_name()}", flush=True)
