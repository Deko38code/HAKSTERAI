"""Everyday tasks on real Linux desktops, each in a fresh machine:  modal run real/bench.py [--only wiki,form] [--options '{...}'] [--name x]"""
import itertools, json, os, time
from pathlib import Path
import modal

HERE = Path(__file__).parent; L = HERE.parent
image = (modal.Image.debian_slim(python_version="3.12").apt_install("xvfb", "xfce4", "xfce4-terminal", "mousepad", "thunar", "chromium", "libreoffice-calc", "libreoffice-writer", "libreoffice-gtk3", "dbus-x11", "wmctrl", "xdotool", "xclip", "x11-xserver-utils", "x11-xkb-utils", "imagemagick", "fonts-dejavu", "fonts-liberation", "adwaita-icon-theme", "procps", "ristretto", "galculator")
         .pip_install("numpy", "mss", "python-xlib", "pillow").run_commands("mkdir -p /etc/chromium.d /etc/chromium/policies/managed; echo 'export CHROMIUM_FLAGS=\"$CHROMIUM_FLAGS --no-sandbox --disable-gpu --no-first-run --no-default-browser-check --password-store=basic --remote-debugging-port=9222 --user-data-dir=/root/.chrome\"' > /etc/chromium.d/live", "xdg-settings set default-web-browser chromium.desktop || true"))
if modal.is_local(): image = image.add_local_file(str(HERE / "desk.py"), "/real/desk.py").add_local_file(str(HERE / "hands.py"), "/real/hands.py").add_local_file(str(L / "wire.py"), "/live/wire.py").add_local_file(str(L / "../ril/frame_codec.py"), "/live/frame_codec.py").add_local_file(str(Path(os.getenv("CARGO_TARGET_DIR", L.parent / ".target")) / "release/liblivenet.so"), "/livenet.so")
app = modal.App("rt-live-real", image=image)


@app.function(cpu=8, memory=8192, timeout=1800, region="us-east", single_use_containers=True, max_containers=8)
def one(task, relay, key, options, limit, turn):
    import sys, traceback
    sys.path[:0] = ["/real", "/live"]; os.environ["LIVE_KEY"] = key
    try:
        import desk
        return desk.run(task, relay, options, limit, turn)
    except Exception: return dict(task=task, ok=False, broke=traceback.format_exc()[-1500:])


AGAIN = ("didn't", "did not", "hasn't", "try again", "retry", "nothing happened", "went nowhere", "no effect", "not registered")
def facts(r):
    """Actions; how many of them because the last one was thought to have failed; tokens are not known here."""
    T = r.get("turns", []); n = [x for x in T if "«" in (x.get("text") or "") and "noop!" not in x["text"]]; first = {x["p"] for x in n[:1] if x.get("p")}
    return len(n), sum(any(w in (x.get("thought") or "").lower() for w in AGAIN) for x in n if x.get("p") not in first), sum("noop!" in (x.get("text") or "") for x in T)


@app.local_entrypoint()
def main(only: str = "", options: str = "{}", name: str = "default", limit: float = 45.0, variants: str = "", rounds: int = 1):
    """`variants`: a JSON file {name: options}. The desktops start side by side; the sessions come one after the other (the server has one), variants and tasks in turn."""
    import sys
    sys.path[:0] = [str(HERE), str(L)]; src = (HERE / "desk.py").read_text(); tasks = [l.split('"')[1] for l in src[src.index("TASKS = {"):src.index("def run(")].splitlines() if l.startswith('    "')]; tasks = [t for t in tasks if not only or t in only.split(",")]; tasks = [t for t in tasks if not only or t in only.split(",")]
    relay, key = (L / ".run/endpoint").read_text().strip(), (L / ".run/key").read_text().strip(); V = json.loads(Path(variants).read_text()) if variants else {name: json.loads(options)}; R = {v: [] for v in V}
    with modal.Queue.ephemeral() as turn:
        turn.put("go"); calls = [(k, v, t, one.spawn(t, relay, key, {"machine": "a Linux desktop (XFCE)", **V[v]}, limit, turn)) for k in range(rounds) for t in tasks for v in V]
        for k, v, t, c in calls:
            try: r = c.get()
            except Exception as e: r = dict(task=t, ok=False, broke=repr(e)[:300])
            if r.get("stopped") or r.get("lost") or "could not connect" in r.get("broke", ""):
                print("somebody else has connected, or the server is gone: the rest is not run", flush=True); [x[3].cancel() for x in calls]; break
            d = L / ".run" / (f"real_{v}" if rounds == 1 else f"real_{v}_{k + 1}"); d.mkdir(exist_ok=True); (d / f"{t}.png").write_bytes(r.pop("png", b"")); (d / f"{t}.json").write_text(json.dumps(r)); R[v].append(r); a, again, noop = facts(r)
            print(f"{'RIGHT' if r['ok'] else 'wrong'}  {v:8s} {k + 1} {t:9s} {r.get('seconds', 0):5.1f} s  {a:3d} actions, {again:2d} as a retry, {noop:3d} noop, {'said done' if r.get('said_done') else 'ran out of time'}" + ("\n" + r["broke"] if "broke" in r else ""), flush=True)
    for v, x in R.items(): print(f"{v}: {sum(r['ok'] for r in x)} of {len(x)} right, {sum(facts(r)[0] for r in x)} actions, {sum(facts(r)[1] for r in x)} as a retry, {sum(r.get('seconds', 0) for r in x):.0f} s")
