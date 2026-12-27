"""A plain screenshot -> Inkling 2 Small on Tinker -> action loop on the Mac (no live server): python loop.py "task" [--steps 40] [--think] [--size 1280x736]
Every step: a screenshot of the Mac's main screen (screencapture), squeezed to --size, Thinking Machines' own prompt format, one action, carried out with Quartz.
Saved: inkling/tinker/runs/<time>/ (step_NNN.jpg, log.jsonl) and site/tinker/<time>.html."""
import sys, os, json, time, subprocess, argparse, io, html, base64
from pathlib import Path
from PIL import Image, ImageDraw
sys.path.insert(0, str(Path(__file__).parent)); import tink
ap = argparse.ArgumentParser(); ap.add_argument("task"); ap.add_argument("--steps", type=int, default=40); ap.add_argument("--think", action="store_true"); ap.add_argument("--size", default="1280x736"); ap.add_argument("--mac", default=os.getenv("MAC") or os.getenv("LIVE_TEST_MAC")); a = ap.parse_args()
if not a.mac: raise SystemExit("Set MAC or supply --mac")
W, H = map(int, a.size.split("x")); run = time.strftime("%m%d_%H%M%S"); out = Path(__file__).parent / "runs" / run; out.mkdir(parents=True)
mac = lambda c: subprocess.run(["ut", "exec", f"@{a.mac}", c], capture_output=True, text=True, timeout=60).stdout.strip()
subprocess.run(["ut", "cp", str(Path(__file__).parent / "mac_do.py"), f"{a.mac}:/tmp/mac_do.py"], capture_output=True)
SW, SH = map(int, mac("python3 /tmp/mac_do.py size").split()); print(f"screen {SW}x{SH} points; screenshots squeezed to {W}x{H}", flush=True)
hist, log = [], []
for k in range(a.steps):
    t0 = time.time(); mac("screencapture -x -m -t jpg /tmp/tl.jpg"); subprocess.run(["ut", "cp", f"{a.mac}:/tmp/tl.jpg", str(out / "shot.jpg")], capture_output=True)
    im = Image.open(out / "shot.jpg").convert("RGB").resize((W, H), Image.BICUBIC); t_shot = time.time() - t0
    text, ms = tink.act(im, a.task, history=hist[-8:], think=a.think); p = tink.click_of(text)
    if p: mac(f"python3 /tmp/mac_do.py click {p[0] / W * SW:.1f} {p[1] / H * SH:.1f}")
    elif text.startswith("type("): mac(f"python3 /tmp/mac_do.py type {json.dumps(text[5:].rstrip(')').strip().strip(chr(34)))}")
    elif text.startswith("key("): mac(f"python3 /tmp/mac_do.py key {text[4:].rstrip(')').strip().strip(chr(34))}")
    elif text.startswith("wait("): time.sleep(.5)
    d = im.copy(); g = ImageDraw.Draw(d)
    if p: g.ellipse((p[0] - 9, p[1] - 9, p[0] + 9, p[1] + 9), outline=(255, 0, 255), width=3)
    d.save(out / f"step_{k:03d}.jpg", quality=85); e = dict(step=k, action=text, click=p, model_ms=round(ms), shot_ms=round(t_shot * 1e3)); log.append(e); print(json.dumps(e), flush=True)
    (out / "log.jsonl").open("a").write(json.dumps(e) + "\n"); hist.append(("(screenshot omitted)" if hist else a.task, text))
    if text.startswith("done("): break
site = Path(__file__).resolve().parents[2] / "site/tinker"; site.mkdir(parents=True, exist_ok=True)
rows = "".join(f"<div><p>step {e['step']}: <b>{html.escape(e['action'])}</b> &middot; model {e['model_ms']} ms</p><img src='data:image/jpeg;base64,{base64.b64encode((out / f'step_{e['step']:03d}.jpg').read_bytes()).decode()}' width=960></div>" for e in log)
(site / f"{run}.html").write_text(f"<!doctype html><meta charset=utf-8><body style='background:#111;color:#ddd;font:14px system-ui'><h3>Tinker loop {run}: {html.escape(a.task)} ({W}x{H}, {'thinks' if a.think else 'no thinking'})</h3>{rows}")
print("page:", f"http://localhost:8766/tinker/{run}.html")
