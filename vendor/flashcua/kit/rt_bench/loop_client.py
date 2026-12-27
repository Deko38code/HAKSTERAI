#!/usr/bin/env python3
"""Closed-loop frame client for the real-time profile.

Sends one streaming chat request per frame, appending each frame and the
model's reply to the conversation, like an agent playing a game. Records
client-side timestamps on CLOCK_MONOTONIC, the same clock the server-side
profiler uses, so both sides share one timeline (client and server must be on
the same machine).

Stdlib only, apart from Pillow for generating synthetic frames.

    python loop_client.py --out runs/base --turns 24 --history 8
"""

import argparse
import base64
import http.client
import io
import json
import os
import time
from pathlib import Path

now = time.monotonic_ns

SYSTEM = (
    "You are playing a fast-paced game. Each turn you get the current frame. "
    "Reply with one short line: the next action to take."
)


def make_frames(n: int, width: int, height: int, quality: int, tag: str = "") -> list[bytes]:
    """Synthetic game-like frames: a static HUD and a few moving objects.

    `tag` is drawn into the frame so that two runs never send identical
    images (identical frames would hit the server's caches from the last run).
    """
    from PIL import Image, ImageDraw

    frames = []
    for i in range(n):
        img = Image.new("RGB", (width, height), (24, 28, 38))
        d = ImageDraw.Draw(img)
        for gx in range(0, width, 80):
            d.line([(gx, 0), (gx, height)], fill=(34, 40, 54))
        for gy in range(0, height, 80):
            d.line([(0, gy), (width, gy)], fill=(34, 40, 54))
        d.rectangle([0, 0, width, 44], fill=(12, 14, 20))
        d.text((16, 14), f"HP 87   AMMO {30 - i % 30:02d}   SCORE {i * 150}", fill="white")
        d.text((width - 150, 14), f"FRAME {i:04d}", fill=(200, 200, 90))
        if tag:
            d.text((width // 2 - 60, 14), tag, fill=(120, 130, 150))
        ex = int(width * (0.15 + 0.7 * ((i * 37) % 100) / 100))
        ey = int(height * (0.25 + 0.5 * ((i * 53) % 100) / 100))
        d.ellipse([ex - 28, ey - 28, ex + 28, ey + 28], fill=(210, 60, 60))
        d.text((ex - 22, ey + 34), "ENEMY", fill=(240, 150, 150))
        px = int(width * (0.5 + 0.3 * ((i * 11) % 50 - 25) / 25))
        d.rectangle([px - 20, height - 120, px + 20, height - 60], fill=(70, 150, 230))
        d.line([(width // 2 - 12, height // 2), (width // 2 + 12, height // 2)], fill="white")
        d.line([(width // 2, height // 2 - 12), (width // 2, height // 2 + 12)], fill="white")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality)
        frames.append(buf.getvalue())
    return frames


def load_frames(path: str) -> list[bytes]:
    exts = {".jpg", ".jpeg", ".png", ".webp"}
    files = sorted(p for p in Path(path).iterdir() if p.suffix.lower() in exts)
    if not files:
        raise SystemExit(f"no images found in {path}")
    return [p.read_bytes() for p in files]


def frame_part(data: bytes, uuid: str | None, by_ref: bool) -> dict:
    part: dict = {"type": "image_url"}
    if by_ref:
        # Reference a frame the server has already seen: no bytes resent.
        part["image_url"] = None
    else:
        mime = "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
        b64 = base64.b64encode(data).decode()
        part["image_url"] = {"url": f"data:{mime};base64,{b64}"}
    if uuid is not None:
        part["uuid"] = uuid
    return part


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--model", default=None, help="default: first served model")
    ap.add_argument("--out", required=True, help="profile dir (same as VLLM_RT_PROFILE_DIR)")
    ap.add_argument("--images", default=None, help="dir of frames; default: synthetic")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--jpeg-quality", type=int, default=85)
    ap.add_argument("--turns", type=int, default=24)
    ap.add_argument(
        "--history",
        type=int,
        default=-1,
        help="past turns kept in the conversation: -1 grow forever, 0 none, "
        "K sliding window of K turns",
    )
    ap.add_argument("--max-tokens", type=int, default=32)
    ap.add_argument("--warmup", type=int, default=2, help="untimed warmup requests")
    ap.add_argument("--think-ms", type=float, default=0.0, help="pause between turns")
    ap.add_argument(
        "--image-ref",
        choices=["inline", "uuid", "uuid-ref"],
        default="inline",
        help="inline: resend every frame as base64 (default). uuid: also tag "
        "frames with a uuid. uuid-ref: send old frames by uuid only.",
    )
    ap.add_argument("--no-thinking", action="store_true", help="enable_thinking=false")
    ap.add_argument(
        "--question",
        default="Turn {turn}. What is the next action?",
        help="per-turn user text; {turn} is replaced by the turn number",
    )
    ap.add_argument("--label", default="", help="free-text label stored with the run")
    ap.add_argument(
        "--frame-tag",
        default=None,
        help="text drawn into synthetic frames; default is unique per run so "
        "runs never share server caches. Fix it to compare two servers on "
        "identical input.",
    )
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    run_tag = f"{os.getpid()}-{int(time.time())}"
    frames = (
        load_frames(args.images)
        if args.images
        else make_frames(
            max(args.turns, 8),
            args.width,
            args.height,
            args.jpeg_quality,
            args.frame_tag if args.frame_tag is not None else run_tag,
        )
    )

    conn = http.client.HTTPConnection(args.host, args.port, timeout=600)
    if args.model is None:
        conn.request("GET", "/v1/models")
        args.model = json.loads(conn.getresponse().read())["data"][0]["id"]

    records = []
    history: list[dict] = []  # alternating user / assistant messages

    def one_turn(turn: int, frame: bytes, timed: bool) -> str:
        t_build0 = now()
        uid = f"{run_tag}-f{turn}" if args.image_ref != "inline" else None
        user = {
            "role": "user",
            "content": [
                frame_part(frame, uid, by_ref=False),
                {"type": "text", "text": args.question.format(turn=turn)},
            ],
        }
        messages = [{"role": "system", "content": SYSTEM}, *history, user]
        body: dict = {
            "model": args.model,
            "messages": messages,
            "max_tokens": args.max_tokens,
            "temperature": 0.0,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if args.no_thinking:
            body["chat_template_kwargs"] = {"enable_thinking": False}
        payload = json.dumps(body).encode()
        t_send = now()
        conn.request(
            "POST",
            "/v1/chat/completions",
            body=payload,
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        t_headers = now()
        if resp.status != 200:
            raise SystemExit(f"HTTP {resp.status}: {resp.read()[:500]!r}")

        token_times: list[int] = []
        text, reasoning, rid, usage = [], [], None, None
        t_first_chunk = None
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
            if t_first_chunk is None:
                t_first_chunk = t
            rid = rid or chunk.get("id")
            usage = chunk.get("usage") or usage
            for choice in chunk.get("choices", ()):
                delta = choice.get("delta", {})
                piece = delta.get("content")
                think = delta.get("reasoning") or delta.get("reasoning_content")
                if piece or think:
                    token_times.append(t)
                    if piece:
                        text.append(piece)
                    if think:
                        reasoning.append(think)
        resp.read()
        t_done = now()
        reply = "".join(text)

        if timed:
            records.append(
                {
                    "turn": turn,
                    "rid": rid,
                    "t_build0": t_build0,
                    "t_send": t_send,
                    "t_headers": t_headers,
                    "t_first_chunk": t_first_chunk,
                    "t_first_token": token_times[0] if token_times else None,
                    "t_done": t_done,
                    "token_times": token_times,
                    "payload_bytes": len(payload),
                    "frame_bytes": len(frame),
                    "n_messages": len(messages),
                    "n_images": sum(
                        1
                        for m in messages
                        if isinstance(m["content"], list)
                        for p in m["content"]
                        if p["type"] == "image_url"
                    ),
                    "usage": usage,
                    "reply": reply[:200],
                    "reasoning_chars": sum(map(len, reasoning)),
                }
            )

        # Keep this turn in the conversation for the next request.
        if args.history != 0:
            if args.image_ref == "uuid-ref":
                user = {
                    "role": "user",
                    "content": [frame_part(b"", uid, by_ref=True), user["content"][1]],
                }
            history.extend([user, {"role": "assistant", "content": reply or "wait"}])
            if args.history > 0:
                del history[: max(0, len(history) - 2 * args.history)]
        return reply

    # Warmup uses a separate, throwaway conversation.
    saved_history_mode = args.history
    args.history = 0
    for i in range(args.warmup):
        one_turn(-1 - i, frames[-1 - (i % len(frames))], timed=False)
    args.history = saved_history_mode
    history.clear()

    t_run0 = now()
    for turn in range(args.turns):
        reply = one_turn(turn, frames[turn % len(frames)], timed=True)
        r = records[-1]
        ttft = (r["t_first_token"] - r["t_send"]) / 1e6 if r["t_first_token"] else float("nan")
        total = (r["t_done"] - r["t_send"]) / 1e6
        ntok = (r["usage"] or {}).get("completion_tokens", len(r["token_times"]))
        print(
            f"turn {turn:3d}  imgs {r['n_images']:3d}  payload {r['payload_bytes'] / 1e6:6.2f} MB  "
            f"ttft {ttft:8.1f} ms  total {total:8.1f} ms  out {ntok:3d} tok  | {reply[:50]!r}",
            flush=True,
        )
        if args.think_ms > 0:
            time.sleep(args.think_ms / 1e3)

    meta = {
        "args": vars(args),
        "t_run0": t_run0,
        "t_run1": now(),
        "wall_time": time.time(),
        "requests": records,
    }
    out = Path(args.out) / "client.json"
    out.write_text(json.dumps(meta))
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
