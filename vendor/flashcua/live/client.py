"""Headless test client: plays recorded screens at 10 per second to a live server and measures every step.
python client.py <relay host:port> [--episode 0] [--seconds 20] [--say "..."] [--every 3 (ticks per recorded screen)] [--settle 0]"""
import argparse
import json
import os
import statistics as st
import sys
import threading
import time
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).parent; sys.path[:0] = [str(HERE), str(HERE / "../ril")]
import wire
from frame_codec import delta_frame

ap = argparse.ArgumentParser(); ap.add_argument("relay"); ap.add_argument("--episode", type=int, default=0); ap.add_argument("--seconds", type=float, default=20); ap.add_argument("--say", default=None); ap.add_argument("--also", default=None, help='"<second>:<sentence>" while it runs'); ap.add_argument("--every", type=int, default=3)
ap.add_argument("--settle", type=float, default=0); ap.add_argument("--out", default=None); ap.add_argument("--quiet", action="store_true"); a = ap.parse_args()
if not os.getenv("LIVE_KEY"):
    os.environ["LIVE_KEY"] = (HERE / ".run/key").read_text().strip()
net = wire.Net(str(Path(os.getenv("CARGO_TARGET_DIR", HERE.parent / ".target")) / "release/liblivenet.so")); W = json.loads((HERE / "../ril/workload/workload.json").read_text())["episodes"][a.episode]
shots = [np.ascontiguousarray(np.asarray(Image.open(HERE / "../ril/workload" / f).convert("RGB").resize((1920, 1088)))) for f in W["frames"][:int(a.seconds * 10 / a.every) + 2]]
task = a.say or W["steps"][0]["segments"][-1][1].split("Instruction: ")[1].split("<|im_end|>")[0]
t0 = time.perf_counter(); now = lambda: (time.perf_counter() - t0) * 1e3; link = net.connect(a.relay); print(f"connected in {now():.0f} ms, round trip {link.rtt():.1f} ms")
seen, turns, off, over = {}, [], [], False; sent = {}


def receive():
    while not over:
        try: m = link.recv(100)
        except ConnectionError: return
        if m is None: continue
        t = now()
        if m[0] == wire.TOKENS:
            for n, f, fin, text in wire.parse_tokens(m[1]):
                s = seen.setdefault(n, dict(first=t, frame=f, text="", last=None, pieces=0))
                if text != s["text"]: s["text"] = text; s["pieces"] += 1; s["last"] = t
                if fin and "fin" not in s: s["fin"] = t
        else:
            d = json.loads(m[1])
            if "pong" in d: off.append((t - d["pong"], d["at"] - (t + d["pong"]) / 2))
            elif "turn" in d: turns.append(d["turn"])
            else: print("server:", d)


threading.Thread(target=receive, daemon=True).start()
link.send(wire.CTRL, wire.ctrl(utc_base_ms=wire.utc_base_ms(now())))
for _ in range(10): link.send(wire.CTRL, wire.ctrl(ping=now(), settle_ms=a.settle)); time.sleep(.03)
prev, start, skipped = None, now(), 0; link.send(wire.SAY, wire.say(now(), task)); also = [(float(x.split(":", 1)[0]), x.split(":", 1)[1]) for x in ([a.also] if a.also else [])]; said = []
for n in range(int(a.seconds * 10)):
    time.sleep(max(0, (start + 100 * n - now()) / 1e3)); t = now()
    while also and (t - start) / 1e3 >= also[0][0]: link.send(wire.SAY, wire.say(t, also[0][1])); said.append(t); also.pop(0)
    cur = shots[min(n // a.every, len(shots) - 1)]
    if link.waiting(): skipped += 1; continue
    if prev is None: body, base = wire.whole(cur.tobytes()), wire.NONE
    else: body, base = (b"" if prev[1] is cur else delta_frame(cur, prev[1], "x", "y")[1]), prev[0]
    link.send(wire.FRAME, wire.frame(n, t, base, 1920, 1088, max([k for k, s in list(seen.items()) if "fin" in s], default=0), body)); prev = (n, cur); sent[n] = (t, now(), len(body))
time.sleep(1.2); over = True; d = min(off)[1]; q = lambda v, p: sorted(v)[int(p * (len(v) - 1))] if v else float("nan")
T = [t for t in turns if t["frame"] is not None]
if not a.quiet:
    for t in turns[:60]: print(f"  turn {t['n']:3d} frame {t['frame']} prompt {t['prompt']:6d}  " + (f"V sent +{t['v'] - t['got']:4.1f}  first token +{t['first'] - t['got']:6.1f}" if t["frame"] is not None else " " * 34) + f"  done +{t['end'] - t['p']:6.1f}  {t['tokens']:3d} tok  {'HEARD ' if t['say'] else ''}{'AGAIN ' if t['redo'] else ''}{t['text'][:80]!r}")
rows = {"frame taken -> at the server": [t["got"] - d - t["t_cap"] for t in T], "at the server -> first token": [t["first"] - t["got"] for t in T], "first -> last token": [t["end"] - t["first"] for t in T],
        "frame taken -> first piece here": [seen[t["n"]]["first"] - t["t_cap"] for t in T if t["n"] in seen], "frame taken -> whole action here": [seen[t["n"]]["fin"] - t["t_cap"] for t in T if "fin" in seen.get(t["n"], {})]}
print(f"{len(turns)} turns in {a.seconds:g} s, {skipped} frames skipped, frame bytes median {st.median(x[2] for x in sent.values()):.0f}")
for k, v in rows.items(): print(f"  {k:34s} median {q(v, .5):6.1f}  p90 {q(v, .9):6.1f}  worst {q(v, 1):6.1f} ms")
for s in said:
    h = [t for t in turns if any(abs(x[1] - s) < 1e-3 for x in t["heard"])]
    if h: print(f"  sentence at {s - start:.0f} ms -> action that heard it, whole, here: {seen[h[0]['n']]['fin'] - s:.1f} ms  {h[0]['text']!r}")
if a.out: Path(a.out).write_text(json.dumps(dict(turns=turns, seen=seen, sent=sent, offset=d, start=start)))
link.close()
