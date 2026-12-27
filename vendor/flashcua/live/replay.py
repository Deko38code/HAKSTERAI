"""Asks the model again at moments of recorded sessions (saved with the option "dump"), n times for each version, on the live server.
For measuring how often it does something (says "it failed", does more than was asked, ...) far more often than whole tasks can show it.
python replay.py <session files> --variants f.json [--n 4] [--per 12] [--out .run/replay_x.jsonl]
Every moment gets the context a session would have built: the turns before it as they were understood, each with its screenshot."""
import argparse
import json
import os
import random
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).parent; sys.path.insert(0, str(HERE))
import wire

ap = argparse.ArgumentParser(); ap.add_argument("files", nargs="+"); ap.add_argument("--variants", required=True); ap.add_argument("--n", type=int, default=4)
ap.add_argument("--per", type=int, default=12, help="moments a session at most, spread evenly"); ap.add_argument("--out", default=None); ap.add_argument("--flight", type=int, default=6)
ap.add_argument("--max-tokens", type=int, default=1500); a = ap.parse_args()
if min(a.per, a.n, a.flight, a.max_tokens) < 1:
    ap.error("--per, --n, --flight and --max-tokens must be positive")
run_dir = Path(os.getenv("LIVE_RUN", HERE / ".run"))
V = json.loads(Path(a.variants).read_text()); out = open(a.out or run_dir / f"replay_{time.strftime('%H%M%S')}.jsonl", "a")


def turns(d): return [e for e in d if isinstance(e, dict) and "text" in e and "thought" in e]


def kept(e): return e["text"].partition("«")[2].strip() != "noop!»" or bool(e.get("say"))      # what a session keeps in its context (session.turn)


def moments(T, per):
    hist, M = [], []
    for i, e in enumerate(T):
        if e.get("frame") is not None and "jpg" not in e: return []                     # (not recorded with its screenshots)
        M.append((i, list(hist)))
        if kept(e): hist.append(i)
    if per == 1: return M[:1]
    if len(M) > per: M = [M[round(k * (len(M) - 1) / (per - 1))] for k in range(per)]
    return M


if not os.getenv("LIVE_KEY"):
    os.environ["LIVE_KEY"] = (HERE / ".run/key").read_text().strip()
net = wire.Net(str(Path(os.getenv("CARGO_TARGET_DIR", HERE.parent / ".target")) / "release/liblivenet.so")); link = net.connect((run_dir / "endpoint").read_text().strip())
got, lock = {}, threading.Condition(); pongs = set()


def listen():
    while True:
        try: m = link.recv(100)
        except ConnectionError: print("connection lost", flush=True); os._exit(1)
        if m is None or m[0] == wire.TOKENS: continue
        d = json.loads(m[1])
        with lock:
            if "replayed" in d: got[d["replayed"]["id"]] = d["replayed"]; lock.notify_all()
            if "pong" in d: pongs.add(d["pong"]); lock.notify_all()


threading.Thread(target=listen, daemon=True).start()
link.send(wire.CTRL, wire.ctrl(options={"replay": True, "prime": False})); time.sleep(.3)


def wait(cond, s):
    t = time.time()
    with lock:
        while not cond() and time.time() - t < s: lock.wait(.5)
        return cond()


def sync(tag):
    link.send(wire.CTRL, wire.ctrl(ping=tag))
    if not wait(lambda: tag in pongs, 60): raise SystemExit("the server does not answer")


img, sent_imgs, k = {}, set(), 0
for path in a.files:
    d = json.loads(Path(path).read_text()); T = turns(d); M = moments(T, a.per)
    if not M: print(f"{path}: no screenshots recorded, skipped", flush=True); continue
    task = " / ".join(e["say"] for e in T if e.get("say"))
    link.send(wire.CTRL, wire.ctrl(replay_clear=1)); sent_imgs.clear()
    need = sorted({i for m, h in M for i in [m, *h] if T[i].get("frame") is not None})
    for i in need: k += 1; img[i] = k; link.send(wire.CTRL, wire.ctrl(rimg=[k, T[i]["jpg"]])); time.sleep(.03)
    sync(f"{path}-{k}")
    jobs = []
    for m, h in M:
        order = list(V.items()); random.shuffle(order)
        for name, o in order:
            e = T[m]; jid = f"{Path(path).stem}/{m}/{name}"
            job = dict(id=jid, options=o, n=a.n, max_tokens=a.max_tokens, now=[img.get(m) if e.get("frame") is not None else None, e.get("say", ""), e.get("stamp", "")],
                       turns=[[img[i] if T[i].get("frame") is not None else None, T[i].get("say", ""), T[i].get("stamp", ""), T[i]["thought"] + "</think>" + T[i]["text"]] for i in h])
            jobs.append((job, dict(file=path, task=task, turn=m, of=len(T), variant=name, was=dict(thought=T[m]["thought"], text=T[m]["text"]), stamp=e.get("stamp", ""))))
    t0, todo, live = time.time(), list(jobs), {}
    while todo or live:
        while todo and len(live) < a.flight: job, meta = todo.pop(0); link.send(wire.CTRL, wire.ctrl(replay=job)); live[job["id"]] = (job, meta, time.time())
        wait(lambda: any(j in got for j in live), 120)
        for j in [j for j in live if j in got]:
            job, meta, ts = live.pop(j); r = got.pop(j)
            if "error" in r: print(f"{j}: {r['error']}", flush=True); continue
            out.write(json.dumps(dict(meta, prompt=r["prompt"], answers=r["answers"], s=round(time.time() - ts, 2))) + "\n"); out.flush()
        for j in [j for j, (_, _, ts) in live.items() if time.time() - ts > 300]: print(f"{j}: no answer in 300 s", flush=True); live.pop(j)
    print(f"{path}: {task[:50]!r}, {len(M)} moments x {len(V)} versions x {a.n} in {time.time() - t0:.0f} s", flush=True)
link.send(wire.CTRL, wire.ctrl(stop=1)); time.sleep(.5)
