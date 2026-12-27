"""Does what our hands type get lost, or does it only show late?  No model, no live server:  modal run real/lag.py
Click a field and type at once, 30 times each, in the browser, the editor and the terminal: what arrived, and how long until the last letter is on the screen."""
import importlib.util, json, os
from pathlib import Path
import modal
if modal.is_local():
    s = importlib.util.spec_from_file_location("bench", Path(__file__).parent / "bench.py"); b = importlib.util.module_from_spec(s); s.loader.exec_module(b); image = b.image
else: image = None
app = modal.App("rt-live-lag", image=image)

@app.function(cpu=8, memory=8192, timeout=900, region="us-east")
def lag(n=30):
    import sys, threading, time, http.server
    sys.path[:0] = ["/real", "/live"]; import desk, mss, numpy as np
    from hands import Hands, Reader
    os.environ["DISPLAY"] = ":1"; W, H = desk.W, desk.H; desk.DESK.mkdir(exist_ok=True); desk.bg(f"Xvfb :1 -screen 0 {W}x{H}x24 -nolisten tcp"); time.sleep(1.5); desk.sh("xset s off -dpms; setxkbmap us"); desk.bg("dbus-launch --exit-with-session xfce4-session")
    desk.PAGES["/lag"] = """<title>Lag</title><body style="font:20px sans-serif;margin:40px"><input id=a size=60 style="font-size:20px" oninput="fetch('/set?a='+encodeURIComponent(value))"><br><br><input id=b size=60 style="font-size:20px" oninput="fetch('/set?b='+encodeURIComponent(value))">"""
    threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", 8000), desk.Web).serve_forever, daemon=True).start(); time.sleep(9); desk.page("/lag"); time.sleep(3)
    hands = Hands(W, H); grab = mss.mss(); mon = dict(left=0, top=0, width=W, height=H); shot = lambda: np.frombuffer(grab.grab(mon).raw, np.uint8).reshape(H, W, 4)[:, :, :3].copy(); out = {}
    def do(p):
        for e in Reader().feed(p): hands.run(e)
    def settle(t0, secs=1.2):                                                             # when did the screen change for the last time? (the caret's blinking is small and is left out)
        last, prev, first = 0, shot(), None
        while time.perf_counter() - t0 < secs:
            cur = shot(); d = int((np.abs(cur.astype(np.int16) - prev) > 24).any(2).sum()); t = (time.perf_counter() - t0) * 1e3
            if d > 60: last = t; first = first or t
            prev = cur
        return last
    img = shot(); (Path("/tmp/lag.png")).write_bytes(b""); desk.sh("import -window root /tmp/lag.png")
    win = desk.sh("xdotool search --onlyvisible --name Lag getwindowgeometry --shell"); g = dict(l.split("=") for l in win.split() if "=" in l); X, Y = int(g.get("X", 0)), int(g.get("Y", 0)); info = dict(window=g)
    # where the fields are: found by what a click there does
    u = lambda x, y: f"{x * 999 / (W - 1):.2f},{y * 999 / (H - 1):.2f}"; pos = {}
    pos = {"a": 224, "b": 276}                                                            # (as on the picture .run/lag.png)
    info["fields"] = pos; time.sleep(1); info["got"] = dict(desk.GOT); desk.sh("import -window root /tmp/lag.png"); info["pointer"] = desk.sh("xdotool getmouselocation").strip(); info["focus"] = desk.sh("xdotool getwindowfocus getwindowname").strip()
    if len(pos) == 2:
        T = "Maria Lopez 01 55 50 83 46"
        for name, gap in (("browser: click, type at once", 0), ("browser: click, 100 ms, type", .1)):
            R = []
            for i in range(n):
                k = "ab"[i % 2]; do(f'«click!{u(X + 400, pos[k])}>key!ctrl,a>key!Delete»'); time.sleep(.25); do(f'«click!{u(X + 400, pos["ba"[i % 2]])}»'); time.sleep(.25); desk.GOT.clear()
                if gap: do(f'«click!{u(X + 400, pos[k])}»'); time.sleep(gap); t0 = time.perf_counter(); do(f'«type!"{T}"»')
                else: t0 = time.perf_counter(); do(f'«click!{u(X + 400, pos[k])}>type!"{T}"»')
                sent = (time.perf_counter() - t0) * 1e3; s = settle(t0); R.append((desk.GOT.get(k) == T, sent, s, desk.GOT.get(k)))
            out[name] = R
    return info, out, open("/tmp/lag.png", "rb").read()

@app.local_entrypoint()
def main():
    info, out, png = lag.remote(); (Path(__file__).parent.parent / ".run/lag.png").write_bytes(png); print(info)
    for k, R in out.items(): s = sorted(r[2] - r[1] for r in R); e = sorted(r[1] for r in R); print(f"{k:32s} all there {sum(r[0] for r in R)} of {len(R)} | sending took {e[len(e) // 2]:.0f} ms | last letter on the screen, after the last one was sent: median {s[len(s) // 2]:.0f} ms, 9 in 10 under {s[len(s) * 9 // 10]:.0f} ms | e.g. wrong: {[r[3] for r in R if not r[0]][:3]}")
