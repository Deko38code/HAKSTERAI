#!/usr/bin/env python3
"""Replay a recorded Gym-Anything computer-use episode against the server.

Each step sends exactly what the real Qwen3.5 agent sent at that step
(few-shot-cua `Qwen35VLAgent`): its system prompt and `computer_use` tool
definition, the task instruction, one PNG screenshot per step resized the way
the agent resizes it, the agent's recorded replies as history, at most
`image_max` live screenshots with older ones folded to text in chunks of
`fold_size`, thinking off. History is teacher-forced from the recording, so
the context is the real one whatever this server's model answers.

Writes the same client.json as loop_client.py, so build_dashboard.py works
unchanged. "total" per turn is the time to the complete action.

    python cua_replay.py --out runs/x --episode <episode_dir> --turns 40
"""

import argparse
import base64
import http.client
import io
import json
import math
import os
import time
from pathlib import Path

now = time.monotonic_ns
HERE = Path(__file__).resolve().parent
DEFAULT_EPISODE = os.getenv("RT_EPISODE", str(Path(__file__).resolve().parents[2] / "episode"))


def smart_resize(height, width, factor=32, min_pixels=4 * 32 * 32, max_pixels=16 * 16 * 4 * 12800):
    h = max(factor, round(height / factor) * factor)
    w = max(factor, round(width / factor) * factor)
    if h * w > max_pixels:
        beta = math.sqrt((height * width) / max_pixels)
        h = max(factor, math.floor(height / beta / factor) * factor)
        w = max(factor, math.floor(width / beta / factor) * factor)
    elif h * w < min_pixels:
        beta = math.sqrt(min_pixels / (height * width))
        h = math.ceil(height * beta / factor) * factor
        w = math.ceil(width * beta / factor) * factor
    return int(h), int(w)


def process_image(path: Path, fmt: str = "png", quality: int = 90, png_level: int | None = None) -> tuple[str, int, str]:
    """The agent's process_image: resize to the model grid, then encode.

    Returns (base64 payload, payload bytes, media type). `png` is what the
    agent does; `png_level` sets zlib effort (0 = stored) without changing
    pixels; `raw` sends the same pixels uncompressed (lossless, needs the
    server's image/x-raw-rgb support); `jpeg` changes the pixels.
    """
    from PIL import Image

    im = Image.open(path)
    h, w = smart_resize(im.size[1], im.size[0])
    buf = io.BytesIO()
    mime = "image/png"
    if fmt == "jpeg":
        im.convert("RGB").resize((w, h)).save(buf, format="JPEG", quality=quality)
        mime = "image/jpeg"
    elif fmt == "raw":
        # Exactly the pixels the server gets from decoding the agent's PNG
        # in RGB mode.
        buf.write(im.resize((w, h)).convert("RGB").tobytes())
        mime = f"image/x-raw-rgb;width={w};height={h}"
    elif png_level is not None:
        im.resize((w, h)).save(buf, format="PNG", compress_level=png_level)
    else:
        im.resize((w, h)).save(buf, format="PNG")
    raw = buf.getvalue()
    return base64.b64encode(raw).decode(), len(raw), mime


def folded_prefix(total: int, image_max: int, fold_size: int) -> int:
    k = 0
    while total - k > image_max:
        k += fold_size
    return min(k, total)


def build_messages(system_prompt, collapsed_text, instruction, shots, responses, image_max, fold_size,
                   mime="image/png", uuids=None, by_ref=False, warm=False):
    """Qwen35VLAgent.build_messages with history_n >= len(shots).

    `warm=True` builds the part of the request that is known before the
    newest screenshot exists: everything up to and including the previous
    reply. Sent with max_tokens=1 while the environment is busy, it puts
    that prefix in the server's KV cache ahead of the real request.
    """
    total = len(shots)
    k = folded_prefix(total, image_max, fold_size)
    prompt = (
        "\nPlease generate the next move according to the UI screenshot, instruction and previous actions.\n\n"
        f"Instruction: {instruction}\n\nPrevious actions:\nNone"
    )
    wrap = lambda parts: [{"type": "text", "text": "<tool_response>\n"}, *parts, {"type": "text", "text": "\n</tool_response>"}]
    messages = [{"role": "system", "content": [{"type": "text", "text": system_prompt}]}]
    for step in range(1, total + 1):
        first, collapsed = step == 1, step <= k
        if collapsed:
            content = [{"type": "text", "text": prompt}] if first else wrap([{"type": "text", "text": collapsed_text}])
        elif warm and step == total:
            # The screenshot for this step has not been taken yet, so the
            # known prefix ends with the previous reply. Do not send the
            # opening "<tool_response>" text of the coming user message: the
            # Qwen chat template would take that unterminated message for a
            # new user query and render every earlier assistant turn
            # differently, so nothing after the first turn would match.
            break
        else:
            if by_ref and step < total:
                # A screenshot the server already has: send its id, not its bytes.
                img = {"type": "image_url", "image_url": None}
            else:
                img = {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{shots[step - 1]}"}}
            if uuids is not None:
                img["uuid"] = uuids[step - 1]
            content = [img, {"type": "text", "text": prompt}] if first else wrap([img])
        messages.append({"role": "user", "content": content})
        if step <= total - 1:
            messages.append({"role": "assistant", "content": [{"type": "text", "text": responses[step - 1]}]})
    return messages


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--model", default=None)
    ap.add_argument("--out", required=True)
    ap.add_argument("--episode", default=DEFAULT_EPISODE)
    ap.add_argument("--instruction", default=None, help="task instruction text")
    ap.add_argument("--start", type=int, default=0, help="first step to time")
    ap.add_argument("--turns", type=int, default=40)
    ap.add_argument("--image-max", type=int, default=20)
    ap.add_argument("--fold-size", type=int, default=10)
    ap.add_argument("--max-tokens", type=int, default=2048)
    ap.add_argument("--temperature", type=float, default=0.0, help="agent default is 1.0")
    ap.add_argument("--warmup", type=int, default=2)
    ap.add_argument("--image-ref", choices=["inline", "uuid-ref"], default="inline",
                    help="uuid-ref: tag screenshots with an id and send old ones by id only")
    ap.add_argument("--png-level", type=int, default=None,
                    help="zlib level for PNG frames (0 = stored); lossless, default is Pillow's 6")
    ap.add_argument("--prewarm", choices=["off", "fold", "all"], default="off",
                    help="after a reply, send the next request's known prefix with max_tokens=1 "
                    "(as the agent could while the environment runs): before fold steps only, or every step")
    ap.add_argument("--prewarm-tokens", type=int, default=1, help="max_tokens of a pre-warm request")
    ap.add_argument("--prewarm-delay-ms", type=float, default=50.0,
                    help="pause between a reply and its pre-warm request: the server needs a moment "
                    "after a request ends before that request's own prefill is reusable")
    ap.add_argument("--think-ms", type=float, default=0.0,
                    help="idle time after each step, standing in for the environment executing the "
                    "action and taking the next screenshot (a real agent waits here anyway)")
    ap.add_argument("--frame-format", choices=["png", "jpeg", "raw"], default="png",
                    help="png is what the agent sends; jpeg changes pixels slightly")
    ap.add_argument("--jpeg-quality", type=int, default=90)
    ap.add_argument("--label", default="")
    args = ap.parse_args()

    ep = Path(args.episode)
    cfg = json.loads((HERE / "cua_prompt.json").read_text())
    responses = json.loads((ep / "responses.json").read_text())["model_responses"]
    summary = json.loads((ep / "summary.json").read_text())
    instruction = args.instruction or (
        f"Complete the task '{summary['task'].split('@')[0].replace('_', ' ')}' "
        f"in the open application ({summary['env'].split('@')[0]})."
    )
    last = min(args.start + args.turns, len(responses))
    # The agent resizes and re-encodes each screenshot once, when it arrives.
    shots, shot_bytes, prep_ns = [], [], []
    for i in range(last):
        t = now()
        b64, n, mime = process_image(ep / f"frame_{i:05d}.png", args.frame_format, args.jpeg_quality, args.png_level)
        prep_ns.append(now() - t)
        shots.append(b64)
        shot_bytes.append(n)

    os.makedirs(args.out, exist_ok=True)
    conn = http.client.HTTPConnection(args.host, args.port, timeout=900)
    if args.model is None:
        conn.request("GET", "/v1/models")
        args.model = json.loads(conn.getresponse().read())["data"][0]["id"]

    records = []
    run_tag = f"{os.getpid()}-{int(time.time())}"
    uuids = [f"{run_tag}-s{i}" for i in range(last)] if args.image_ref == "uuid-ref" else None
    try:
        import orjson

        dumps = orjson.dumps
    except ImportError:
        dumps = lambda o: json.dumps(o).encode()
    warm_ms: dict[int, float] = {}

    def post(body: dict):
        """Send one streaming request; returns timings and the reply."""
        payload = dumps(body)
        t_send = now()
        conn.request("POST", "/v1/chat/completions", body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        return payload, t_send, resp

    def prewarm(next_step: int) -> None:
        """Warm the server's cache with the next request's known prefix."""
        t0 = now()
        messages = build_messages(
            cfg["system_prompt"], cfg["collapsed_text"], instruction,
            shots[: next_step + 1], responses, args.image_max, args.fold_size,
            mime=mime, uuids=uuids[: next_step + 1] if uuids else None,
            by_ref=uuids is not None, warm=True,
        )
        body = {
            "model": args.model, "messages": messages, "max_tokens": args.prewarm_tokens,
            "temperature": args.temperature, "stream": False,
            "chat_template_kwargs": {"enable_thinking": False},
        }
        conn.request("POST", "/v1/chat/completions", body=dumps(body), headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        data = resp.read()
        if resp.status != 200:
            raise SystemExit(f"prewarm HTTP {resp.status}: {data[:300]!r}")
        warm_ms[next_step] = (now() - t0) / 1e6

    def one_step(step: int, timed: bool) -> None:
        t_build0 = now()
        messages = build_messages(
            cfg["system_prompt"], cfg["collapsed_text"], instruction,
            shots[: step + 1], responses, args.image_max, args.fold_size,
            mime=mime, uuids=uuids[: step + 1] if uuids else None,
            # A by-reference screenshot must have been sent in full once.
            by_ref=uuids is not None and timed and step > args.start,
        )
        body = {
            "model": args.model,
            "messages": messages,
            "max_tokens": args.max_tokens,
            "temperature": args.temperature,
            "stream": True,
            "stream_options": {"include_usage": True},
            "chat_template_kwargs": {"enable_thinking": False},
        }
        payload, t_send, resp = post(body)
        t_headers = now()
        if resp.status != 200:
            raise SystemExit(f"HTTP {resp.status}: {resp.read()[:500]!r}")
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
        reply = "".join(text)
        n_images = sum(1 for m in messages for p in m["content"] if p["type"] == "image_url")
        records.append({
            "turn": step, "rid": rid, "t_build0": t_build0, "t_send": t_send, "t_headers": t_headers,
            "t_first_chunk": t_first_chunk, "t_first_token": token_times[0] if token_times else None,
            "t_done": t_done, "token_times": token_times, "payload_bytes": len(payload),
            "frame_bytes": shot_bytes[step], "frame_prep_ms": prep_ns[step] / 1e6,
            "n_messages": len(messages), "n_images": n_images, "usage": usage,
            "reply": reply, "recorded_reply": responses[step],
            "has_tool_call": "<tool_call>" in reply, "reasoning_chars": 0,
            "prewarm_ms": warm_ms.get(step),
        })
        r = records[-1]
        ttft = (r["t_first_token"] - t_send) / 1e6 if r["t_first_token"] else float("nan")
        u = usage or {}
        print(
            f"step {step:3d}  imgs {n_images:2d}  body {len(payload) / 1e6:6.1f} MB  prompt {u.get('prompt_tokens', 0):6d} tok  "
            f"first token {ttft:8.1f} ms  action {(t_done - t_send) / 1e6:8.1f} ms  out {u.get('completion_tokens', 0):3d} tok  "
            f"| {reply.splitlines()[0][:60] if reply else ''!r}",
            flush=True,
        )

    for i in range(args.warmup):
        one_step(0, timed=False)
    t_run0 = now()
    for step in range(args.start, last):
        one_step(step, timed=True)
        nxt = step + 1
        if nxt < last and args.prewarm != "off":
            is_fold = folded_prefix(nxt + 1, args.image_max, args.fold_size) != folded_prefix(
                nxt, args.image_max, args.fold_size
            )
            if args.prewarm == "all" or is_fold:
                time.sleep(args.prewarm_delay_ms / 1e3)
                prewarm(nxt)
        if args.think_ms > 0:
            time.sleep(args.think_ms / 1e3)

    meta_args = dict(vars(args))
    meta_args.update(
        history=-1, images=f"episode {ep.name[:24]} ({summary['env']}, {summary['task']})",
image_ref=f"{args.image_ref} {args.frame_format.upper()}, max {args.image_max} live, fold {args.fold_size}", width=0, height=0,
        workload="cua_replay",
    )
    out = Path(args.out) / "client.json"
    out.write_text(json.dumps({"args": meta_args, "t_run0": t_run0, "t_run1": now(), "wall_time": time.time(), "requests": records}))
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
