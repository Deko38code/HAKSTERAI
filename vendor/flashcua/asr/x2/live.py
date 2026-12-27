"""The engine on the test sets: is the text that of the authors' code, when is every piece written (compute included), how long does a step take.
python x2/live.py --n 20 [--rt 1: fed in real time, moments by the wall clock]   -> /out/<name>.json for x2score.py"""
import argparse, json, sys, time
import numpy as np, torch
sys.path.insert(0, "/asr/x2"); from engine import *
from transformers import AutoProcessor
ap = argparse.ArgumentParser(); ap.add_argument("--n", type=int, default=20); ap.add_argument("--sets", default="test_clean,test_other,voxpopuli,spgispeech,common_voice,earnings22,ami"); ap.add_argument("--skip", type=int, default=0, help="leave out the first so many of the shuffled utterances"); ap.add_argument("--rt", type=int, default=0); ap.add_argument("--name", default="x2live"); ap.add_argument("--thrs", default="2", help="P(write) that is enough to write, one run each; 2: only when it is the likeliest"); ap.add_argument("--path", default="/v/X2Streaming-ASR-4B-1009"); a = ap.parse_args()
t0 = time.time(); E = Engine(a.path); tk = AutoProcessor.from_pretrained("/v/X2Streaming-ASR-4B-1009").tokenizer; print(f"ready in {time.time() - t0:.0f} s, {torch.cuda.get_device_name()}, {torch.cuda.memory_allocated() / 1e9:.1f} GB", flush=True); import gc; gc.collect(); gc.disable()
for thr in map(float, a.thrs.split(",")):
    E.thr.fill_(thr); out, wait, word, late = [], [], [], 0
    for s in a.sets.split(","):
        me = json.load(open(f"/v/ls/{s}.json")); au = np.load(f"/v/ls/{s}.npy", mmap_mode="r"); json.dump(me, open(f"/out/{s}.json", "w"))
        for i in np.random.default_rng(0).permutation(len(me))[a.skip: a.skip + a.n]:
            x = np.concatenate([np.asarray(au[me[i]["at"]: me[i]["at"] + me[i]["n"]], np.float32) / 32768, np.zeros(8000 + 40, np.float32)]); x = torch.from_numpy(x).pin_memory(); E.reset(); E.wav[-40:].copy_(x[:40]); ev, ids, free = [], [], 0.0; T0 = time.perf_counter()
            for k in range((len(x) - 40) // STEP):
                at = (STEP * (k + 1) + 40) / 16000  # when the step's last sample has arrived
                if a.rt:
                    while time.perf_counter() - T0 < at: pass
                t = time.perf_counter(); start = max(at, free); now = lambda: (time.perf_counter() - T0) if a.rt else start + time.perf_counter() - t
                def say(q): ids.append(q); ev.append((now(), q))
                w = E.step(x[STEP * k + 40: STEP * (k + 1) + 40], say); dt = time.perf_counter() - t; free = start + dt; (word if w else wait).append(dt); late += dt > .08
            full, pieces = "", []
            for j, (tm, _) in enumerate(ev): z = tk.decode(ids[: j + 1], skip_special_tokens=True); pieces.append((tm, z[len(full):] if z.startswith(full) else "")); full = z if z.startswith(full) else full
            out.append((s, int(i), pieces, tk.decode(ids, skip_special_tokens=True).strip()))
    json.dump(out, open(f"/out/{a.name}" + (f"_t{thr:g}" if thr < 2 else "") + ".json", "w")); q = lambda v: f"median {np.median(v) * 1e3:.2f} ms, p95 {np.percentile(v, 95) * 1e3:.2f}, max {max(v) * 1e3:.1f}"; print(f"write at {thr:g}: {len(out)} utterances, {'real time' if a.rt else 'audio clock'}; a step that waits: {q(wait)} | a step that writes (all its pieces): {q(word)} | over 80 ms: {late}", flush=True)
