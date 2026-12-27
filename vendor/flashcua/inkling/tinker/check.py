"""Saved Click Grid frames from a live session through Tinker: does Thinking Machines' own serving click a row low too?
python check.py <session json> [n]   (the frames as the live server got them, 1280x736)"""
import sys, json, base64, io, re
import numpy as np
from PIL import Image
sys.path.insert(0, __file__.rsplit("/", 1)[0]); import tink
THINK = "--think" in sys.argv; EFF = float(next((a.split("=")[1] for a in sys.argv if a.startswith("--effort=")), 0)); TEMP = float(next((a.split("=")[1] for a in sys.argv if a.startswith("--temp=")), 0)); NS = 3 if TEMP else 1
sys.argv = [a for a in sys.argv if a != "--think" and not a.startswith("--")]
L = json.load(open(sys.argv[1])); T = [x for x in L if 'first' in x]; n = int(sys.argv[2]) if len(sys.argv) > 2 else 40; rows = []
for i, x in enumerate(T):
    if not re.match(r"«click!", x['text']): continue
    im = Image.open(io.BytesIO(base64.b64decode(x['jpg']))).convert("RGB").resize((1280, 736)); a = np.asarray(im, dtype=np.int16)
    blue = (a[:, :, 2] > 200) & (a[:, :, 0] < 130) & (a[:, :, 1] > 120) & (a[:, :, 1] < 210); ys, xs = np.nonzero(blue[100:690]); ys = ys + 100
    if len(xs) < 40 or xs.max() - xs.min() > 40: continue
    rows.append((i, im, (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2, (xs.max() - xs.min()) / 2 + 1, (ys.max() - ys.min()) / 2 + 1, x['text']))
step = max(1, len(rows) // n); rows = rows[::step][:n]; hit = low = noact = 0; ours_hit = 0
for i, im, cx, cy, rx, ry, ours in rows:
    texts, ms = tink.act(im, "Click the blue square.", think=THINK, effort=EFF, temperature=TEMP, n=NS, max_tokens=4000 if EFF > 0.5 else None); texts = texts if isinstance(texts, list) else [texts]
    m = re.match(r"«click!(\d+),(\d+)", ours); o = (int(m[1]), int(m[2])); oh = abs(o[0] - cx) <= rx and abs(o[1] - cy) <= ry; ours_hit += oh; marks = []
    for text in texts:
        p = tink.click_of(text); h = p is not None and abs(p[0] - cx) <= rx and abs(p[1] - cy) <= ry; lw = p is not None and not h and 25 <= p[1] - cy <= 60; hit += h; low += lw; noact += p is None
        marks.append(f"{p} {'HIT' if h else 'ROW LOW' if lw else 'NO ACTION' if p is None else 'MISS'}")
    print(f"turn {i:3d} square ({cx:.0f},{cy:.0f})  tinker {'; '.join(marks)}  {ms:5.0f} ms | our server: {ours} {'hit' if oh else 'ROW LOW' if 25 <= o[1] - cy <= 60 else 'miss'}", flush=True)
print(f"\nTinker official prompt, {'thinks, effort ' + str(EFF) if THINK else 'no thinking'}, temperature {TEMP}: {hit}/{len(rows) * NS} hit, {low} one row low, {noact} no action | our live server: {ours_hit}/{len(rows)} hit")
