#!/usr/bin/env python3
"""The live agent from a terminal, on Linux: the screen of an X display goes to the live server ten times a second, the actions that come back are carried out
on it, and everything is written down. For evals: one task, or a whole dataset, each task in a session of its own.

  cli.py run "turn on dark mode in the settings"   [--display :1] [--timeout 300] [--out DIR]
  cli.py batch tasks.jsonl                          one task a line: {"id": ..., "task": ..., "setup": "shell", "check": "shell", "timeout": s}
  cli.py look [--save shot.png]                     a picture of the screen, as it would be sent
  cli.py act '«click!640,360>type!"hi"»'            carry out RIL here, without a server (--units 1279,735)

The server: --relay host:port, else live/.run/endpoint (serve.sh writes it); its key: $LIVE_KEY, else live/.run/key. Needs: pip install python-xlib mss numpy pillow.
Each run writes (default site/cli/<time>-<task>/, served at http://localhost:8766/cli/...): run.json, events.jsonl (every message, frame and step, with times),
frames/<n>.jpg (every picture sent that changed), final.png (the whole screen at the end) and index.html (the run, action by action).
setup and check run in a shell, in the dataset file's folder, with DISPLAY, RUN_DIR, LIVE_STATUS and LIVE_TEXT (the model's last words: done!"..."); check passes with exit code 0."""
import argparse
import html
import json
import os
import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent; ROOT = HERE.parent; sys.path[:0] = [str(HERE), str(ROOT / "ril")]
import wire                                                    # noqa: E402
from frame_codec import delta_frame                            # noqa: E402
from ril import Reader, problem                                # noqa: E402

ENDINGS = ("done", "fail", "answer")


def ending(text):
    """done!"...", fail!"...", answer!"...": (how it ended, what it said), else None."""
    last = None
    for s in Reader().feed(text):
        if s[0] == "event": last = s
    if last and last[1] in ENDINGS: return last[1], (last[2][0] if last[2] else "")
    return None


class Run:
    """One task in one session: a picture every 100 ms up, actions down and into the hands; everything into `out`."""
    def __init__(self, a, task, out, desk, hands):
        self.a, self.task, self.out, self.desk, self.hands = a, task, out, desk, hands; (out / "frames").mkdir(parents=True, exist_ok=True)
        self.t0 = time.perf_counter(); self.wall0 = time.time(); self.ev = open(out / "events.jsonl", "w"); self.evl = threading.Lock()
        self.acts, self.order, self.acted, self.units = {}, 1, 0, None; self.over = threading.Event(); self.result = None; self.resync = False
        self.saver = ThreadPoolExecutor(2); self.rtt, self.stats = None, dict(frames=0, changed=0, bytes=0, skipped=0, steps=0, errors=0)
        self.settle, self.drawn = 0.0, 0.0                                     # settle: s that the server wants between an action and the next picture; drawn: when that is over
        self.kick = threading.Event(); self.on_end = None                     # kick: a picture now, not at the next tick; on_end(status, text): the moment it has ended

    def ms(self, t=None): return ((time.perf_counter() if t is None else t) - self.t0) * 1e3

    def log(self, kind, **k):
        with self.evl: self.ev.write(json.dumps({"t": round(self.ms(), 2), "kind": kind, **k}, default=str) + "\n")

    def finish(self, status, text=""):
        if self.result is None:
            self.result = dict(status=status, text=text, at=round(self.ms(), 1)); self.log("result", **self.result)
            if self.on_end:
                try: self.on_end(status, text)
                except Exception as e: self.log("on_end", error=repr(e))
        self.over.set()

    # ---- down
    def receive(self):
        while not self.over.is_set():
            try: m = self.link.recv(100)
            except ConnectionError: self.finish("disconnected"); return
            if m is None: continue
            kind, data, t = m[0], m[1], self.ms()
            if kind == wire.TOKENS:
                for n, f, fin, text in wire.parse_tokens(data): self.on_act(n, f, fin, text, t)
                continue
            try: d = json.loads(data)
            except ValueError: self.log("server", raw=data[:200].hex()); continue
            if "pong" in d:
                rtt = t - d["pong"]
                if self.rtt is None or rtt < self.rtt: self.rtt = rtt; self.link.send(wire.CTRL, wire.ctrl(clock=time.time() * 1e3 - self.ms(), offset=d["at"] - (t + d["pong"]) / 2, rtt=rtt))
                self.log("pong", rtt=round(rtt, 2))
            elif "units" in d:
                self.units = d["units"]; self.settle = d.get("after_input_ms", 0) / 1e3; self.log("units", units=d["units"])
                if self.hands: self.hands.units = tuple(float(x) for x in d["units"])
            elif "turn" in d: self.log("turn", **d["turn"])
            elif "resync" in d: self.resync = True; self.log("resync", **d)
            elif "stuck" in d: self.log("stuck", **d); self.finish("stuck")
            else: self.log("server", **d)

    def on_act(self, n, frame, fin, text, t):
        """The whole text so far of action n (each message repeats it): its new steps to the hands; once it and those before it are final and carried out, it counts."""
        if n < self.order: return
        a = self.acts.get(n)
        if a is None: a = self.acts[n] = dict(reader=Reader(), used=0, final=False, bad=False, frame=frame, first=t, text="", steps=[])
        if len(text) > a["used"]:
            new = a["reader"].feed(text[a["used"]:]); a["used"] = len(text); a["text"] = text
            for s in new:
                if a["bad"]: continue                                                  # (what follows a step that cannot be carried out builds on it)
                e = problem(s)
                if e: a["bad"] = True; self.stats["errors"] += 1; self.link.send(wire.CTRL, wire.ctrl(error=e, act=n)); self.log("error", act=n, error=e, step=s); continue
                rec = dict(step=list(s), got=round(t, 2)); a["steps"].append(rec); self.stats["steps"] += 1
                self.hands.run(s, lambda done, error=None, n=n, rec=rec: self.did(n, rec, done, error))
        if fin and not a["final"]: a["final"] = True; a["last"] = t; self.log("act", act=n, frame=frame, text=text, first=round(a["first"], 2), last=round(t, 2))
        while (x := self.acts.get(self.order)) is not None and x["final"]:
            k = self.order; self.order += 1; self.hands.run(("event", "noop", [], []), lambda done, k=k: self.carried(k, done))

    def did(self, n, rec, done, error=None):
        rec["done"] = round(self.ms(done), 2)
        if error: rec["error"] = error; self.stats["errors"] += 1; self.link.send(wire.CTRL, wire.ctrl(error=error, act=n))     # (the model is told, as the Mac does)
        self.link.send(wire.CTRL, wire.ctrl(did=n, got=rec["got"], done=rec["done"])); self.log("step", act=n, **rec)

    def carried(self, k, done):
        text = self.acts.pop(k, {}).get("text", "")
        if text and text != "«noop!»": self.drawn = done + self.settle
        self.acted = k; self.log("carried", act=k, done=round(self.ms(done), 2)); self.kick.set()
        e = ending(text)
        if e: self.finish(*e)

    # ---- up
    def go(self, relay, options, timeout):
        return self.play(timeout) if self.open(relay, options) else self.close()

    def open(self, relay, options):
        """Connect and have the session set up (before the task, if there is time: nothing here needs the desktop). True once the server has answered."""
        lib = os.environ.get("LIVENET_LIB") or str(Path(os.getenv("CARGO_TARGET_DIR", ROOT / ".target")) / "release/liblivenet.so")
        self.log("open", relay=relay, options=options, wall=self.wall0)
        try: self.link = wire.Net(lib).connect(relay)
        except ConnectionError as e: self.finish("no server", str(e)); return False
        self.log("connected", rtt=round(self.link.rtt(), 2)); threading.Thread(target=self.receive, daemon=True).start()
        if options: self.link.send(wire.CTRL, wire.ctrl(options=options))                 # (before the first turn: the session is set up again with them)
        self.link.send(wire.CTRL, wire.ctrl(after_action=True, utc_base_ms=self.wall0 * 1000))

        def pings():                                                                       # (the clock is set from the quickest of them; nothing waits for them)
            for _ in range(10):
                if self.over.is_set(): return
                self.link.send(wire.CTRL, wire.ctrl(ping=self.ms())); time.sleep(.03)
        threading.Thread(target=pings, daemon=True).start()
        t = time.perf_counter()
        while self.units is None and time.perf_counter() - t < 30 and not self.over.is_set():      # (the session answers once it is set up)
            time.sleep(.005)
            if int((time.perf_counter() - t) / .5) > int((time.perf_counter() - t - .005) / .5): self.link.send(wire.CTRL, wire.ctrl(ping=self.ms()))
        if self.units is None and not self.over.is_set(): self.finish("no session", "the server did not set up a session within 30 s")
        if self.over.is_set(): return False
        self.log("ready", after=round((time.perf_counter() - t) * 1e3, 1)); return True

    def play(self, timeout):
        """The task, on a session open() has set up: the pictures go up from now on."""
        if self.units and self.hands: self.hands.units = tuple(float(x) for x in self.units)
        self.log("start", task=self.task, display=self.desk.name, screen=[self.desk.W, self.desk.H], size=list(self.desk.size), wall=time.time())
        W, H = self.desk.size; n, prev, base, nxt, said = 0, None, wire.NONE, time.perf_counter(), False; end = time.perf_counter() + timeout      # (the time allowed starts now)
        try:
            while not self.over.is_set():
                if not self.kick.wait(max(0, nxt - time.perf_counter())): nxt += .1     # (kicked: a picture at once, the ticks keep their time)
                self.kick.clear()
                time.sleep(max(0, self.drawn - time.perf_counter()))
                if time.perf_counter() > end: self.finish("timeout"); break
                if self.link.waiting(): self.stats["skipped"] += 1; self.log("skip"); continue        # (the last picture is still leaving; the next one carries its changes)
                # A step can finish while we capture, resize or encode. Only
                # acknowledge actions already complete when this look started.
                acted = self.acted
                try: cur, taken = self.desk.look()
                except Exception:
                    if self.result is not None: break                                     # (it has ended: the desktop may be gone already)
                    raise
                tc = self.ms(taken)
                if prev is None or self.resync: payload, b, share, self.resync = wire.whole(cur.tobytes()), wire.NONE, 1.0, False
                else:
                    _, payload, share = delta_frame(cur, prev, "x", "y"); b = base
                    if share == 0: payload = b""
                p = self.desk.pointer(); x, y = (wire.OFF, wire.OFF) if p is None else (int(p[0] / max(1, self.desk.W - 1) * 999), int(p[1] / max(1, self.desk.H - 1) * 999))
                self.link.send(wire.FRAME, wire.frame(n, tc, b, W, H, acted, payload, x, y))
                self.stats["frames"] += 1; self.stats["bytes"] += len(payload)
                self.log("frame", n=n, taken=round(tc, 2), bytes=len(payload), changed=round(share, 4), whole=b == wire.NONE, acted=acted, pointer=[x, y])
                if share > 0 and self.a.frames != "none": self.stats["changed"] += 1; self.saver.submit(self.save, n, cur)
                elif self.a.frames == "all": self.saver.submit(self.save, n, cur)
                prev, base, n = cur, n, n + 1
                if n % 20 == 0: self.link.send(wire.CTRL, wire.ctrl(ping=self.ms()))
                if not said: said = True; self.link.send(wire.SAY, wire.say(self.ms(), self.task)); self.log("say", text=self.task)
        except KeyboardInterrupt: self.finish("interrupted")
        return self.close()

    def save(self, n, pixels):
        from PIL import Image
        Image.fromarray(pixels).save(self.out / "frames" / f"{n:06d}.jpg", quality=82)

    def close(self):
        if self.result and self.result["status"] not in ENDINGS and hasattr(self, "link"):
            try: self.link.send(wire.CTRL, wire.ctrl(stop=True))
            except Exception: pass
            self.hands.drop()
        time.sleep(.3)                                                                  # (the last messages, and the hands' last steps)
        try:
            g = self.desk.grab()
            if g is not None: g.save(self.out / "final.png")
        except Exception as e: self.log("final", error=repr(e))
        if hasattr(self, "link"):
            self.over.set(); time.sleep(.15); self.link.close()
        self.saver.shutdown(wait=True); self.ev.close()
        r = dict(task=self.task, **(self.result or dict(status="?")), seconds=round(self.ms() / 1e3, 2), started=time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(self.wall0)),
                 rtt=self.rtt, units=self.units, screen=[self.desk.W, self.desk.H], size=list(self.desk.size), **self.stats, dir=str(self.out))
        (self.out / "run.json").write_text(json.dumps(r, indent=1)); report(self.out, r); return r


# ---- the page of a run
def report(out, r):
    ev = [json.loads(l) for l in (out / "events.jsonl").read_text().splitlines() if l.strip()]
    frames = sorted(int(p.stem) for p in (out / "frames").glob("*.jpg")); taken = {e["n"]: e["taken"] for e in ev if e["kind"] == "frame"}
    turns = {e.get("n"): e for e in ev if e["kind"] == "turn"}; steps = {}; carried = {e["act"]: e["done"] for e in ev if e["kind"] == "carried"}
    errors = {}
    for e in ev:
        if e["kind"] == "step": steps.setdefault(e["act"], []).append(e)
        if e["kind"] == "error": errors.setdefault(e["act"], []).append(e["error"])
    U = r.get("units") or [1279, 735]; said = next((e["t"] for e in ev if e["kind"] == "say"), 0)
    def marks(n):
        """where the action's steps point, over its screenshot"""
        out = []
        for s in steps.get(n, []):
            st = s["step"]
            if st[0] != "event": continue
            a = st[2][1:] if st[1] == "scroll" else st[2]
            try: v = [float(x) for x in a[:4]] if st[1] not in ("note",) else [float(x) for x in a[:2]]
            except ValueError: continue
            for i in range(0, len(v) - 1, 2): out.append(f"<span class=m style='left:{v[i] / U[0] * 100:.2f}%;top:{v[i + 1] / U[1] * 100:.2f}%' title='{html.escape(st[1])}'></span>")
        return "".join(out)
    def shot(f, n):
        k = max((x for x in frames if x <= f), default=None)
        return f"<a class=s href='frames/{k:06d}.jpg'><img src='frames/{k:06d}.jpg' loading=lazy>{marks(n)}</a>" if k is not None else ""
    rows = []
    for e in (e for e in ev if e["kind"] == "act"):
        n, f = e["act"], e["frame"]; tf = taken.get(f); body = e["text"].partition("«")[2] or e["text"]; quiet = body.strip() == "noop!»"
        lat = f"{e['first'] - tf:.0f} / {e['last'] - tf:.0f}" if tf is not None else ""; done = f"{carried[n] - tf:.0f}" if n in carried and tf is not None else ""
        st = "<br>".join(html.escape(f"{s['step'][1] + '!' + ','.join(s['step'][2]) if s['step'][0] == 'event' else 'type ' + repr(s['step'][1])}  {s['done'] - s['got']:.0f} ms") for s in steps.get(n, []) if "done" in s)
        tu = turns.get(n, {}); tk = f"{tu.get('prompt', '')} / {tu.get('tokens', '')}" if tu else ""
        th = (tu.get("thought") or "").replace("<think>", "").strip(); th = f"<details><summary>thought ({len(th)} chars)</summary><pre>{html.escape(th)}</pre></details>" if th else ""
        rows.append(f"<tr class='{'q' if quiet else ''}'><td>{n}</td><td>{((tf or 0) - said) / 1e3:.2f}</td><td>{shot(f, n)}</td><td>{th}<pre>{html.escape(e['text'])}</pre>"
                    + "".join(f"<div class=err>{html.escape(x)}</div>" for x in errors.get(n, [])) + f"</td><td class=st>{st}</td><td>{lat}</td><td>{done}</td><td>{tk}</td></tr>")
    ok = r.get("status") == "done"
    (out / "index.html").write_text(f"""<!doctype html><meta charset=utf-8><title>{html.escape(r.get('task', '')[:80])}</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{{font:13px system-ui;margin:20px;background:#111;color:#ddd}} label{{display:inline-flex;align-items:center;white-space:nowrap;gap:3px}} pre,.st{{overflow-wrap:anywhere}} h1{{font-size:17px}} table{{border-collapse:collapse;width:100%}} td,th{{border-bottom:1px solid #333;padding:6px;vertical-align:top;text-align:left}}
img{{width:320px;border-radius:4px;display:block}} .s{{position:relative;display:inline-block}} .m{{position:absolute;width:12px;height:12px;transform:translate(-50%,-50%);border:2px solid #f33;border-radius:50%;box-shadow:0 0 0 1px #fff}} pre{{white-space:pre-wrap;margin:0;font:12px ui-monospace}} .q{{opacity:.45}} .err{{color:#f80}} .st{{font:11px ui-monospace;color:#9a9}}
summary{{color:#888;cursor:pointer;font-size:11px}} .b{{display:inline-block;padding:2px 8px;border-radius:9px;background:{'#164' if ok else '#633'}}} a{{color:#8bf}} .hide-q .q{{display:none}}</style>
<h1>{html.escape(r.get('task', ''))}</h1>
<p><span class=b>{html.escape(r.get('status', '?'))}</span> {html.escape(r.get('text') or '')}</p>
<p>{r.get('seconds')} s · {len(rows)} actions · {r.get('steps')} steps · {r.get('errors')} errors · {r.get('frames')} pictures sent ({r.get('changed')} changed, {r.get('bytes', 0) / 1e6:.1f} MB, {r.get('skipped')} skipped)
 · round trip {r.get('rtt') or 0:.1f} ms · screen {r.get('screen')} sent as {r.get('size')} · <a href=final.png>final screen</a> · <a href=events.jsonl>events.jsonl</a> · <a href=run.json>run.json</a>
 · <label><input type=checkbox onchange="document.body.classList.toggle('hide-q',this.checked)"> hide noop!</label></p>
<p>Frame time is relative to sending the task. Action times start at frame capture and include the network.</p>
<table><tr><th>#</th><th>Frame (s)</th><th>Screen</th><th>Response</th><th>Steps carried out</th><th>First / final update (ms)</th><th>Completed (ms)</th><th>Prompt / generated tokens</th></tr>
{''.join(rows)}</table>""")


# ---- commands
def endpoint(a):
    if a.relay: return a.relay
    p = Path(os.getenv("LIVE_RUN", HERE / ".run")) / "endpoint"
    if p.exists(): return p.read_text().strip()
    sys.exit("no server: give --relay, or start one with live/serve.sh")


def slug(s): return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:40] or "task"


def xvfb(size):
    """A virtual X display of its own (Xvfb): its name; it goes when this program does."""
    import atexit, shutil
    if not shutil.which("Xvfb"): sys.exit("--xvfb needs Xvfb (apt install xvfb)")
    n = next(n for n in range(90, 200) if not Path(f"/tmp/.X11-unix/X{n}").exists() and not Path(f"/tmp/.X{n}-lock").exists())
    p = subprocess.Popen(["Xvfb", f":{n}", "-screen", "0", f"{size}x24", "-nolisten", "tcp"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); atexit.register(p.terminate)
    t = time.time()
    while not Path(f"/tmp/.X11-unix/X{n}").exists():
        if p.poll() is not None or time.time() - t > 10: sys.exit("Xvfb did not start")
        time.sleep(.05)
    print(f"Xvfb :{n} ({size})"); return f":{n}"


def setup_x(a):
    if getattr(a, "xvfb", None): a.display = xvfb(a.xvfb)
    if a.display: os.environ["DISPLAY"] = a.display


def setup_env(a):
    setup_x(a)
    os.environ.setdefault("LIVE_KEY", (HERE / ".run/key").read_text().strip() if (HERE / ".run/key").exists() else "")
    options = dict(json.loads(a.options)) if a.options else {}
    if a.machine: options["machine"] = a.machine
    from desk import Desk, Hands
    W, H = (int(x) for x in a.size.lower().split("x")); desk = Desk(a.display, (W, H)); return options, desk, Hands(desk, cmd=a.cmd, typing_ms=a.typing_ms)


def one(a, task, out, desk, hands, options, timeout, relay):
    r = Run(a, task, out, desk, hands).go(relay, options, timeout)
    print(f"{r['status']:>12}  {r['seconds']:6.1f} s  {r.get('text') or ''}"[:200]); print(f"              {out}/index.html  ({url(out)})")
    return r


def url(out):
    try: return "http://localhost:8766/" + str(Path(out).resolve().relative_to((ROOT / "site").resolve())) + "/"
    except ValueError: return str(out)


def cmd_run(a):
    options, desk, hands = setup_env(a); out = Path(a.out) if a.out else ROOT / "site/cli" / f"{time.strftime('%Y%m%d-%H%M%S')}-{slug(a.task)}"
    r = one(a, a.task, out, desk, hands, options, a.timeout, endpoint(a)); sys.exit(0 if r["status"] == "done" else 1)


def shell(cmd, env, cwd, timeout):
    """-> (exit code, what it printed); a command that runs too long is killed and counts as failed"""
    try: c = subprocess.run(cmd, shell=True, env=env, cwd=cwd, capture_output=True, text=True, timeout=timeout); return c.returncode, c.stdout + c.stderr
    except subprocess.TimeoutExpired as e: return -9, f"{e.stdout or ''}{e.stderr or ''}\n(killed after {timeout:g} s)"


def cmd_batch(a):
    options, desk, hands = setup_env(a); relay = endpoint(a); tasks = [json.loads(l) for l in Path(a.file).read_text().splitlines() if l.strip()]
    root = Path(a.out) if a.out else ROOT / "site/cli" / f"{time.strftime('%Y%m%d-%H%M%S')}-batch-{slug(Path(a.file).stem)}"; root.mkdir(parents=True, exist_ok=True)
    res = [json.loads(l) for l in (root / "results.jsonl").read_text().splitlines() if l.strip()] if (root / "results.jsonl").exists() else []; had = {r["id"] for r in res}
    if had: print(f"{len(had)} tasks already in {root}/results.jsonl: not run again")
    for i, T in enumerate(tasks):
        tid = str(T.get("id", i))
        if (a.only and tid not in a.only.split(",")) or tid in had: continue
        out = root / slug(tid); out.mkdir(parents=True, exist_ok=True); env = {**os.environ, "DISPLAY": desk.name, "RUN_DIR": str(out), "TASK_ID": tid, "PYTHON": sys.executable}; cwd = Path(a.file).resolve().parent
        print(f"[{i + 1}/{len(tasks)}] {tid}: {T['task'][:100]}")
        if T.get("setup"):
            code, said = shell(T["setup"], env, cwd, a.setup_timeout); (out / "setup.log").write_text(said)
            if code: print(f"              setup failed ({code}); see {out}/setup.log")
            time.sleep(a.settle)
        try: r = one(a, T["task"], out, desk, hands, options, T.get("timeout", a.timeout), relay)
        except KeyboardInterrupt: raise
        except Exception:
            import traceback; e = traceback.format_exc(); print(e); r = dict(task=T["task"], status="error", text=e.strip().splitlines()[-1], seconds=0, dir=str(out)); (out / "error.log").write_text(e); hands.drop()
        r["id"] = tid
        if T.get("check"):
            code, said = shell(T["check"], {**env, "LIVE_STATUS": r["status"], "LIVE_TEXT": r.get("text") or ""}, cwd, a.setup_timeout)
            r["check"] = dict(code=code, out=said[-4000:]); r["pass"] = code == 0; print(f"              check: {'PASS' if r['pass'] else 'FAIL'}")
        (out / "run.json").write_text(json.dumps(r, indent=1)); res.append(r)
        with open(root / "results.jsonl", "a") as f: f.write(json.dumps(r) + "\n")
        batch_page(root, res); time.sleep(1.0)                                        # (the server closes the session before the next one)
    checked = [r for r in res if "pass" in r]
    print(f"{len(res)} tasks: {sum(r['status'] == 'done' for r in res)} said done, {sum(r['status'] == 'timeout' for r in res)} timed out" + (f", {sum(r['pass'] for r in checked)}/{len(checked)} passed the check" if checked else "") + f"\n{root}/index.html  ({url(root)})")


def batch_page(root, res):
    rows = "".join(f"<tr><td><a href='{slug(r['id'])}/index.html'>{html.escape(r['id'])}</a></td><td>{html.escape(r['task'][:140])}</td><td>{r['status']}</td>"
                   f"<td>{'' if 'pass' not in r else ('PASS' if r['pass'] else 'FAIL')}</td><td>{r['seconds']}</td><td>{html.escape((r.get('text') or '')[:160])}</td></tr>" for r in res)
    (root / "index.html").write_text(f"""<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=15><title>batch</title><style>body{{font:13px system-ui;margin:20px;background:#111;color:#ddd}}
table{{border-collapse:collapse}} td,th{{border-bottom:1px solid #333;padding:5px 8px;text-align:left}} a{{color:#8bf}}</style><h1>{len(res)} tasks</h1>
<table><tr><th>id</th><th>task</th><th>ended</th><th>check</th><th>s</th><th>its last words</th></tr>{rows}</table>""")


def cmd_look(a):
    from desk import Desk
    setup_x(a); W, H = (int(x) for x in a.size.lower().split("x")); d = Desk(a.display, (W, H)); t = time.perf_counter(); px, _ = d.look(); ms = (time.perf_counter() - t) * 1e3
    from PIL import Image
    p = a.save or "look.png"; Image.fromarray(px).save(p); print(f"screen {d.W}x{d.H} on {d.name}, sent as {W}x{H}, taken in {ms:.1f} ms, pointer {d.pointer()} -> {p}")


def cmd_act(a):
    from desk import Desk, Hands
    setup_x(a); W, H = (int(x) for x in a.size.lower().split("x")); d = Desk(a.display, (W, H)); h = Hands(d, cmd=a.cmd, typing_ms=a.typing_ms); h.units = tuple(float(x) for x in a.units.split(","))
    done = threading.Event(); steps = Reader().feed(a.program)
    for s in steps:
        e = problem(s); print(s, "->", e or "ok")
        if not e: h.run(s, lambda t: None)
    h.run(("event", "noop", [], []), lambda t: done.set()); done.wait(30); print("pointer now", d.pointer())


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0]); sub = ap.add_subparsers(dest="command", required=True)
    def common(p):
        p.add_argument("--display", default=None, help="X display (default $DISPLAY)"); p.add_argument("--xvfb", metavar="WxH", help="start a virtual display of this size for the run (Xvfb)"); p.add_argument("--size", default="1280x736", help="pictures sent, WxH, multiples of 32")
        p.add_argument("--cmd", default="ctrl", choices=["ctrl", "super"], help="what cmd! means here"); p.add_argument("--typing-ms", type=float, default=1.0, help="ms between typed characters")
    for name in ("run", "batch"):
        p = sub.add_parser(name); p.add_argument("task" if name == "run" else "file"); common(p)
        p.add_argument("--relay"); p.add_argument("--timeout", type=float, default=300); p.add_argument("--out", help="the run's folder" + ("; an earlier batch's: the tasks in its results.jsonl are not run again" if name == "batch" else "")); p.add_argument("--frames", default="changed", choices=["changed", "all", "none"])
        p.add_argument("--machine", default="an Ubuntu Linux computer", help="what the prompt calls the machine ({MACHINE}); empty: the server's"); p.add_argument("--options", help="JSON: more session options for the server")
        if name == "batch": p.add_argument("--only", help="ids, comma separated"); p.add_argument("--setup-timeout", type=float, default=300); p.add_argument("--settle", type=float, default=1.0, help="s after setup")
    p = sub.add_parser("look"); common(p); p.add_argument("--save")
    p = sub.add_parser("act"); common(p); p.add_argument("program"); p.add_argument("--units", default="1279,735")
    a = ap.parse_args(); {"run": cmd_run, "batch": cmd_batch, "look": cmd_look, "act": cmd_act}[a.command](a)


if __name__ == "__main__":
    main()
