#!/usr/bin/env python3
"""Experiment: what does a pre-warm request leave in the prefix cache?

Runs steps 0..19 of the episode, then around the fold at step 20 sends
variants of the warm request and the real request, printing for each how
many tokens the server actually prefilled (from the profiler's GPU spans).

    python exp_warm.py --port 8021 --events <server run dir>
"""
import argparse, glob, json, time
from pathlib import Path
import http.client
import cua_replay as C

ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=8021)
ap.add_argument("--events", required=True)
ap.add_argument("--upto", type=int, default=20)
args = ap.parse_args()
ep = Path(C.DEFAULT_EPISODE)
cfg = json.loads((C.HERE / "cua_prompt.json").read_text())
responses = json.loads((ep / "responses.json").read_text())["model_responses"]
summary = json.loads((ep / "summary.json").read_text())
instruction = f"Complete the task '{summary['task'].split('@')[0].replace('_', ' ')}' in the open application ({summary['env'].split('@')[0]})."
N = args.upto + 2
shots = []
for i in range(N):
    b64, _, mime = C.process_image(ep / f"frame_{i:05d}.png", "raw")
    shots.append(b64)
tag = f"exp{int(time.time())}"
uuids = [f"{tag}-s{i}" for i in range(N)]
conn = http.client.HTTPConnection("127.0.0.1", args.port, timeout=900)
conn.request("GET", "/v1/models"); model = json.loads(conn.getresponse().read())["data"][0]["id"]
now = time.monotonic_ns


def prefilled(t0, t1):
    time.sleep(0.6)
    out = []
    for f in glob.glob(args.events + "/events.*.jsonl"):
        for line in open(f):
            try:
                e = json.loads(line)
            except json.JSONDecodeError:
                continue
            if e["n"] == "gpu.llm_forward" and t0 <= e["t0"] <= t1 and e["m"]["ntok"] > 1:
                out.append((e["t0"], e["m"]["ntok"]))
    return [n for _, n in sorted(out)]


def send(label, total, warm=False, max_tokens=64, drop_last=False, by_ref_first=True):
    msgs = C.build_messages(cfg["system_prompt"], cfg["collapsed_text"], instruction, shots[:total], responses,
                            20, 10, mime=mime, uuids=uuids[:total], by_ref=by_ref_first, warm=warm)
    if drop_last:
        msgs = msgs[:-1]
    body = {"model": model, "messages": msgs, "max_tokens": max_tokens, "temperature": 0.0, "stream": False,
            "chat_template_kwargs": {"enable_thinking": False}}
    t0 = now()
    conn.request("POST", "/v1/chat/completions", body=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    r = conn.getresponse(); data = json.loads(r.read()); t1 = now()
    if r.status != 200:
        print(label, "HTTP", r.status, str(data)[:200]); return
    u = data["usage"]
    chunks = prefilled(t0, t1)
    print(f"{label:46s} prompt {u['prompt_tokens']:6d}  prefilled {sum(chunks):6d} {chunks}  {(t1 - t0) / 1e6:7.0f} ms", flush=True)


for step in range(args.upto):          # steps 0..upto-1, each real
    send(f"real step {step}" , step + 1, by_ref_first=step > 0) if step in (0, args.upto - 1) else send(f"real step {step}", step + 1)
T = args.upto + 1                       # shots count of the fold step request
send("W(fold) max_tokens=1", T, warm=True, max_tokens=1)
send("W(fold) again", T, warm=True, max_tokens=1)
send("W(fold) without last user msg, 8 tok", T, warm=True, max_tokens=8, drop_last=True)
send("W(fold) again", T, warm=True, max_tokens=1)
send("REAL fold step", T)
send("W(next) max_tokens=1", T + 1, warm=True, max_tokens=1)
send("REAL next step", T + 1)
