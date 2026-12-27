#!/usr/bin/env python3
"""HaksterAI's local adapter onto the vendored FlashCUA desktop stack.

FlashCUA (github.com/Pranjal2041/FlashCUA, Apache-2.0) splits a computer-use agent
into a screen (`live/desk.py`: mss capture + XTest input), an action language
(`live/ril.py`: RIL, parsed as it streams) and a policy (a VLM served over QUIC).
This adapter uses the first two directly, on this machine, with no server and no
GPU: HaksterAI's own model is the policy, so the whole live loop runs locally.

Every command prints exactly one JSON object on stdout. Nothing else may write
to stdout, so the action thread's own diagnostics are redirected to stderr.
"""

import argparse
import io
import json
import os
import sys
import threading
import time
from pathlib import Path

VENDOR = Path(__file__).resolve().parents[4] / "vendor" / "flashcua"
LIVE = VENDOR / "live"


def _fail(msg, **extra):
    print(json.dumps({"ok": False, "error": str(msg), **extra}))
    sys.exit(1)


def _load():
    """Import the vendored modules by path, not by installing them."""
    if not (LIVE / "desk.py").exists():
        _fail(f"vendored FlashCUA not found at {VENDOR} (expected live/desk.py)")
    sys.path.insert(0, str(LIVE))
    try:
        import desk  # noqa: F401
        import ril  # noqa: F401
    except Exception as ex:  # missing numpy/pillow/python-xlib/mss
        _fail(f"cannot import the FlashCUA desktop modules: {ex!r}. "
              f"Install them into {VENDOR / '.venv'} with: "
              f"{VENDOR / '.venv/bin/pip'} install numpy==2.3.5 pillow==13.0.0 "
              f"python-xlib==0.33 mss==10.2.0")
    return desk, ril


def _display(a):
    name = a.display or os.environ.get("DISPLAY") or ""
    if not name:
        _fail("no display: pass --display (e.g. :99 for a private Xvfb) or set DISPLAY")
    return name


def _size(s):
    try:
        w, h = (int(x) for x in str(s).lower().split("x"))
    except ValueError:
        _fail(f"bad --size {s!r}, expected WxH such as 1280x736")
    if w % 32 or h % 32:
        _fail(f"--size {s!r}: both sides must be multiples of 32 (FlashCUA's frame grid)")
    return (w, h)


def _open_desk(desk, a):
    from Xlib import error as xerr
    display, size = _display(a), _size(a.size)
    try:
        return desk.Desk(display, size)
    except xerr.DisplayError as ex:
        _fail(f"no X display {display!r}: {ex}. Start one with Xvfb :99 -screen 0 "
              f"{size[0]}x{size[1]}x24, or use the host display.")


def cmd_probe(a):
    desk, _ = _load()
    d = _open_desk(desk, a)
    print(json.dumps({"ok": True, "display": d.name, "screen": [d.W, d.H],
                      "size": list(d.size), "pointer": list(d.pointer())}))


def cmd_look(a):
    desk, _ = _load()
    d = _open_desk(desk, a)
    t = time.perf_counter()
    px, _ = d.look()
    ms = (time.perf_counter() - t) * 1e3
    from PIL import Image
    out = Path(a.out or (Path(os.environ.get("TMPDIR", "/tmp")) / "hakster-cua-look.png"))
    out.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(px).save(out)
    print(json.dumps({"ok": True, "display": d.name, "screen": [d.W, d.H],
                      "size": [int(px.shape[1]), int(px.shape[0])],
                      "pointer": list(d.pointer()), "ms": round(ms, 1),
                      "png": str(out), "bytes": out.stat().st_size}))


def cmd_parse(a):
    """Validate a RIL program without touching any display."""
    _, ril = _load()
    steps = ril.Reader().feed(a.program)
    out = []
    for s in steps:
        e = ril.problem(s)
        out.append({"step": list(s)[:2] if isinstance(s, tuple) else s,
                    "ok": e is None, "error": e})
    print(json.dumps({"ok": all(x["ok"] for x in out), "count": len(out), "steps": out}))


def cmd_act(a):
    desk, ril = _load()
    d = _open_desk(desk, a)
    steps = ril.Reader().feed(a.program)
    if not steps:
        _fail(f"no RIL event found in {a.program!r}; wrap it in « and », e.g. «click!511,413»")
    h = desk.Hands(d, cmd=a.cmd, typing_ms=a.typing_ms)
    try:
        h.units = tuple(float(x) for x in a.units.split(","))
    except ValueError:
        _fail(f"bad --units {a.units!r}, expected X,Y such as 1279,735")

    results, quiet = [], io.StringIO()
    real_out, sys.stdout = sys.stdout, quiet          # the hands thread prints there
    try:
        for s in steps:
            err = ril.problem(s)
            rec = {"ok": err is None, "error": err}
            if err is None:
                done, at = threading.Event(), []
                t0 = time.perf_counter()
                h.run(s, lambda t: (at.append(t), done.set()))
                if not done.wait(a.step_timeout):
                    rec = {"ok": False, "error": f"step did not complete within {a.step_timeout}s"}
                else:
                    rec["ms"] = round((at[0] - t0) * 1e3, 1)
            results.append(rec)
        done = threading.Event()
        h.run(("event", "noop", [], []), lambda t: done.set())
        done.wait(5)
        pointer = list(d.pointer())
    finally:
        sys.stdout = real_out

    noise = quiet.getvalue().strip()
    print(json.dumps({"ok": all(r["ok"] for r in results), "display": d.name,
                      "steps": results, "pointer": pointer,
                      "held": list(getattr(h, "held_keys", [])),
                      "notes": noise[-500:] if noise else None}))


def cmd_prompt(a):
    """FlashCUA's own system prompt, filled in the way its server fills it."""
    sys.path.insert(0, str(LIVE))
    try:
        from models import common
    except Exception as ex:
        _fail(f"cannot import models.common: {ex!r}")
    f = VENDOR / "live" / "prompt.txt"
    if not f.exists():
        _fail(f"missing {f}")
    w, h = _size(a.size)
    system = f.read_text().strip()
    system = system.replace("{FORM}", common.WORDS if a.form == "words" else common.PLAIN)
    system = system.replace("{TIME}", common.TIME if a.timing else common.UNTIMED)
    system = system.replace("{MACHINE}", a.machine or "a Linux computer")
    system = system.replace("{SIZE}", f"{w}x{h}")
    system = system.replace("{COORDINATES}", common.PIXELS.replace("{W}", str(w - 1)).replace("{H}", str(h - 1)))
    print(json.dumps({"ok": True, "system": system, "size": [w, h],
                      "units": [w - 1, h - 1], "nothing": common.NOTHING}))


def main():
    ap = argparse.ArgumentParser(description="FlashCUA local adapter for HaksterAI")
    sub = ap.add_subparsers(dest="command", required=True)

    def common_args(p):
        p.add_argument("--display", default=None)
        p.add_argument("--size", default="1280x736")
        p.add_argument("--cmd", default="ctrl", choices=["ctrl", "super"])
        p.add_argument("--typing-ms", type=float, default=1.0)

    p = sub.add_parser("probe"); common_args(p)
    p = sub.add_parser("look"); common_args(p); p.add_argument("--out")
    p = sub.add_parser("parse"); p.add_argument("program")
    p = sub.add_parser("act"); common_args(p)
    p.add_argument("program"); p.add_argument("--units", default="1279,735")
    p.add_argument("--step-timeout", type=float, default=8.0)
    p = sub.add_parser("prompt")
    p.add_argument("--size", default="1280x736")
    p.add_argument("--machine", default="a Linux computer")
    p.add_argument("--form", default="plain", choices=["plain", "words"])
    p.add_argument("--timing", type=int, default=1)

    a = ap.parse_args()
    {"probe": cmd_probe, "look": cmd_look, "parse": cmd_parse,
     "act": cmd_act, "prompt": cmd_prompt}[a.command](a)


if __name__ == "__main__":
    main()
