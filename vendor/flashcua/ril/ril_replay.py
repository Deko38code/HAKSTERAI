#!/usr/bin/env python3
"""Replay recorded RIL episodes (ril/build_workload.py) against the server, one request per step.

Each request is the step's exact prompt in the no-think training format, sent as one message of text and image parts
to a server started with ril/passthrough.jinja (which emits the parts verbatim, an image as <|image_pad|>), so no chat
template re-renders the prompt. History is the recording's, whatever this server's model answers.

Writes the client.json that rt_bench/build_dashboard.py reads, plus per step the recorded reply and actions.

    python ril_replay.py --out runs/x --workload /ril/workload [--image-ref uuid-ref --frame-format raw] [--score-steps 3]
"""
import argparse
import base64
import http.client
import io
import json
import math
import os
import socket
import time
from pathlib import Path

now = time.monotonic_ns


def sampling(args) -> dict:
    return {"temperature": 1.0, "top_p": 1e-6, "top_k": -1, "min_p": 0.0} if args.greedy_nucleus else {"temperature": args.temperature}


def smart_resize(height, width, factor=32, min_pixels=4 * 32 * 32, max_pixels=16 * 16 * 4 * 12800):
    h, w = max(factor, round(height / factor) * factor), max(factor, round(width / factor) * factor)
    if h * w > max_pixels:
        beta = math.sqrt((height * width) / max_pixels)
        h, w = max(factor, math.floor(height / beta / factor) * factor), max(factor, math.floor(width / beta / factor) * factor)
    elif h * w < min_pixels:
        beta = math.sqrt(min_pixels / (height * width))
        h, w = math.ceil(height * beta / factor) * factor, math.ceil(width * beta / factor) * factor
    return h, w


def process_image(path, fmt="png"):
    """The screenshot at the model's grid (1920 x 1080 -> 1920 x 1088, 2,040 image tokens): PNG, or the same pixels raw."""
    from PIL import Image

    im = Image.open(path)
    h, w = smart_resize(im.size[1], im.size[0])
    buf = io.BytesIO()
    if fmt == "raw":
        buf.write(im.resize((w, h)).convert("RGB").tobytes())
        mime = f"image/x-raw-rgb;width={w};height={h}"
    else:
        im.resize((w, h)).save(buf, format="PNG")
        mime = "image/png"
    raw = buf.getvalue()
    return base64.b64encode(raw).decode(), len(raw), mime


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--uds", default=None, help="the server's Unix socket (instead of host and port)")
    ap.add_argument("--model", default=None)
    ap.add_argument("--out", required=True)
    ap.add_argument("--workload", default="/ril/workload")
    ap.add_argument("--episodes", type=int, default=3)
    ap.add_argument("--turns", type=int, default=40)
    ap.add_argument("--max-tokens", type=int, default=512)
    ap.add_argument("--temperature", type=float, default=0.0)
    ap.add_argument("--greedy-nucleus", action="store_true", help="greedy decoding written as temperature 1, top-p 1e-6 (the top token "
                    "alone is in the nucleus): what the decode megakernel samples inside its launch")
    ap.add_argument("--warmup", type=int, default=2)
    ap.add_argument("--image-ref", choices=["inline", "uuid-ref"], default="inline")
    ap.add_argument("--frame-format", choices=["png", "raw", "delta"], default="png",
                    help="delta: only the tiles that changed since the previous screenshot (lossless; needs the server's "
                         "raw-frame store)")
    ap.add_argument("--score-steps", type=int, default=0,
                    help="after the replay, the model's loss on the recorded reply of the first N steps of each episode")
    ap.add_argument("--prewarm", choices=["off", "all"], default="off",
                    help="between steps (while the environment runs the action) send the next prompt's known part, everything "
                         "before the new screenshot, with max_tokens=1; its time is recorded, not counted in the action")
    ap.add_argument("--label", default="")
    args = ap.parse_args()

    wl = Path(args.workload)
    work = json.loads((wl / "workload.json").read_text())
    episodes = work["episodes"][: args.episodes]
    shots, arrs = {}, {}
    for k, ep in enumerate(episodes):
        for f, name in enumerate(ep["frames"]):
            t = now()
            if args.frame_format == "delta":
                import numpy as np
                from PIL import Image
                im = Image.open(wl / name)
                h, w = smart_resize(im.size[1], im.size[0])
                arrs[k, f] = np.ascontiguousarray(np.asarray(im.resize((w, h)).convert("RGB")))
                shots[k, f] = (None, 0, None, 0.0)
                continue
            b64, n, mime = process_image(wl / name, args.frame_format)
            shots[k, f] = (b64, n, mime, (now() - t) / 1e6)

    os.makedirs(args.out, exist_ok=True)
    if args.uds:
        class _Unix(http.client.HTTPConnection):
            def connect(self):
                self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.sock.settimeout(self.timeout)
                self.sock.connect(args.uds)
        conn = _Unix("localhost", timeout=60)
    else:
        conn = http.client.HTTPConnection(args.host, args.port, timeout=60)
    if args.model is None:
        conn.request("GET", "/v1/models")
        args.model = json.loads(conn.getresponse().read())["data"][0]["id"]
    try:
        import orjson
        dumps = orjson.dumps
    except ImportError:
        dumps = lambda o: json.dumps(o).encode()

    run_tag = f"{os.getpid()}-{int(time.time())}"
    sent, records = set(), []
    stored = set()      # frames the server keeps the pixels of (its raw-frame store: the last few it was sent)
    prep = {}           # (episode, frame) -> (encode ms, payload bytes, share of tiles changed) of its last encoding

    def content(k, step, by_ref, extra=""):
        parts = []
        for kind, v in step["segments"]:
            if kind == "t":
                parts.append({"type": "text", "text": v})
            else:
                b64, _, mime, _ = shots[k, v]
                if by_ref and (k, v) in sent:
                    img = {"type": "image_url", "image_url": None}       # the server has it: its id, not its bytes
                elif args.frame_format == "delta":
                    import frame_codec as fc
                    t = now()
                    key = f"{run_tag}-e{k}-s{v}"
                    if by_ref and (k, v - 1) in stored:
                        mime, payload, frac = fc.delta_frame(arrs[k, v], arrs[k, v - 1], key, f"{run_tag}-e{k}-s{v - 1}")
                    else:
                        (mime, payload), frac = fc.key_frame(arrs[k, v], key), 1.0
                    b64 = base64.b64encode(payload).decode()
                    prep[k, v] = ((now() - t) / 1e6, len(payload), frac)
                    stored.add((k, v))
                    img = {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}
                else:
                    img = {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}
                if args.image_ref == "uuid-ref":
                    img["uuid"] = f"{run_tag}-e{k}-s{v}"
                parts.append(img)
        if extra:
            parts.append({"type": "text", "text": extra})
        return parts

    def one_step(k, s, turn, timed):
        step = episodes[k]["steps"][s]
        t_build0 = now()
        parts = content(k, step, by_ref=args.image_ref == "uuid-ref" and timed)
        body = {"model": args.model, "messages": [{"role": "user", "content": parts}], "max_tokens": args.max_tokens,
                **sampling(args), "stream": True, "stream_options": {"include_usage": True}}
        payload = dumps(body)
        t_send = now()
        conn.request("POST", "/v1/chat/completions", body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        t_headers = now()
        if resp.status != 200:
            raise SystemExit(f"HTTP {resp.status}: {resp.read()[:800]!r}")
        token_times, text, rid, usage, t_first_chunk = [], [], None, None, None
        while True:
            line = resp.readline()
            if not line:
                break
            if not line.startswith(b"data: "):
                continue
            t = now()
            data = line[6:].strip()
            if data == b"[DONE]":
                break
            chunk = json.loads(data)
            t_first_chunk = t_first_chunk or t
            rid = rid or chunk.get("id")
            usage = chunk.get("usage") or usage
            for choice in chunk.get("choices", ()):
                piece = choice.get("delta", {}).get("content")
                if piece:
                    token_times.append(t)
                    text.append(piece)
        resp.read()
        t_done = now()
        if not timed:
            return
        imgs = [v for kind, v in step["segments"] if kind == "i"]
        sent.update((k, v) for v in imgs)
        reply = "".join(text)
        new = imgs[-1]
        records.append({
            "turn": turn, "episode": k, "step": s, "rid": rid, "t_build0": t_build0, "t_send": t_send, "t_headers": t_headers,
            "t_first_chunk": t_first_chunk, "t_first_token": token_times[0] if token_times else None, "t_done": t_done,
            "token_times": token_times, "payload_bytes": len(payload),
            "frame_bytes": prep[k, new][1] if (k, new) in prep else shots[k, new][1],
            "frame_prep_ms": prep[k, new][0] if (k, new) in prep else shots[k, new][3],
            "tiles_changed": prep[k, new][2] if (k, new) in prep else None, "n_messages": 1, "n_images": len(imgs), "usage": usage, "reply": reply,
            "recorded_reply": step["recorded_final"], "recorded_actions": step["recorded_actions"],
            "has_tool_call": "«" in reply and "»" in reply, "reasoning_chars": 0, "prewarm_ms": warm_ms.get(turn),
        })
        r = records[-1]
        u = usage or {}
        ttft = (r["t_first_token"] - t_send) / 1e6 if r["t_first_token"] else float("nan")
        print(f"ep {k} step {s:3d}  imgs {len(imgs):2d}  body {len(payload) / 1e6:6.1f} MB  prompt {u.get('prompt_tokens', 0):6d} tok  "
              f"first token {ttft:8.1f} ms  action {(t_done - t_send) / 1e6:8.1f} ms  out {u.get('completion_tokens', 0):3d} tok  "
              f"| {reply.strip().splitlines()[-1][:70] if reply.strip() else ''!r}", flush=True)

    warm_ms = {}

    def prewarm(k, s, turn):
        step = episodes[k]["steps"][s]; segs = step["segments"]
        cut = max(i for i, (kind, _) in enumerate(segs) if kind == "i")
        if cut == 0 or not any(kind == "i" for kind, _ in segs[:cut]):
            return                                                       # an episode's first step: nothing is known yet
        t = now()
        body = {"model": args.model, "messages": [{"role": "user", "content": content(k, {"segments": segs[:cut]}, by_ref=args.image_ref == "uuid-ref")}],
                "max_tokens": 1, **sampling(args), "stream": False}
        conn.request("POST", "/v1/chat/completions", body=dumps(body), headers={"Content-Type": "application/json"})
        resp = conn.getresponse(); data = resp.read()
        if resp.status != 200:
            raise SystemExit(f"prewarm HTTP {resp.status}: {data[:400]!r}")
        warm_ms[turn] = (now() - t) / 1e6

    for _ in range(args.warmup):
        one_step(0, 0, -1, timed=False)
    t_run0 = now()
    turn = 0
    for k, ep in enumerate(episodes):
        for s in range(min(args.turns, len(ep["steps"]))):
            if args.prewarm == "all" and s > 0:
                prewarm(k, s, turn)
            one_step(k, s, turn, timed=True)
            turn += 1
    t_run1 = now()

    # the model's loss on the recorded replies: is this the format it was trained on?
    scores = []
    if args.score_steps:
        def post(path, body):
            conn.request("POST", path, body=dumps(body), headers={"Content-Type": "application/json"})
            r = conn.getresponse()
            d = r.read()
            if r.status != 200:
                raise RuntimeError(f"{path} HTTP {r.status}: {d[:400]!r}")
            return json.loads(d)
        for k, ep in enumerate(episodes):
            for s in range(min(args.score_steps, len(ep["steps"]))):
                step = ep["steps"][s]
                target = step["recorded_final"] + "<|im_end|>"
                try:
                    ids = post("/tokenize", {"model": args.model, "prompt": target, "add_special_tokens": False})["tokens"]
                    d = post("/v1/chat/completions", {
                        "model": args.model, "messages": [{"role": "user", "content": content(k, step, False, extra=target)}],
                        "max_tokens": 1, "temperature": 0.0, "prompt_logprobs": 1})
                    pl = d["choices"][0].get("prompt_logprobs") or d.get("prompt_logprobs")
                    tail = pl[-len(ids):]
                    lps = [e[str(i)]["logprob"] for e, i in zip(tail, ids)]
                    top1 = sum(max(e.values(), key=lambda x: x["logprob"])["logprob"] <= e[str(i)]["logprob"] + 1e-6
                               for e, i in zip(tail, ids))
                    scores.append({"episode": k, "step": s, "tokens": len(ids), "nll": -sum(lps) / len(ids),
                                   "top1": top1 / len(ids), "first_tokens_nll": [-x for x in lps[:4]]})
                    print(f"score ep {k} step {s}: {len(ids)} tokens, loss {scores[-1]['nll']:.3f}, recorded token is the "
                          f"model's top choice on {top1}/{len(ids)}", flush=True)
                except Exception as ex:  # noqa: BLE001
                    print(f"score ep {k} step {s}: failed: {ex!r}"[:400], flush=True)
                    break

    meta = dict(vars(args))
    meta.update(history=-1, images=f"{len(episodes)} RIL episodes: " + ", ".join(e["task"] for e in episodes),
                image_ref=f"{args.image_ref} {args.frame_format.upper()}, recorded folding", width=0, height=0,
                workload="ril_replay", transport="unix socket" if args.uds else "tcp", image_max=16, fold_size=8, start=0, think_ms=0.0)
    out = Path(args.out) / "client.json"
    out.write_text(json.dumps({"args": meta, "t_run0": t_run0, "t_run1": t_run1, "wall_time": time.time(),
                               "requests": records, "scores": scores}))
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
