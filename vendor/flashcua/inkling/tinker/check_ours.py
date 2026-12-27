"""Our live server's exact prompts (from the session log), sent to Tinker instead: same tokens, same screenshot. Row-low there too -> our prompt; not -> our serving.
python check_ours.py <session json> [n]"""
import sys, json, base64, io, re
import numpy as np, tinker
from PIL import Image
sys.path.insert(0, __file__.rsplit("/", 1)[0]); import tink
TEMP = float(next((a.split("=")[1] for a in sys.argv if a.startswith("--temp=")), 0)); NS = 3 if TEMP else 1; sys.argv = [a for a in sys.argv if not a.startswith("--temp=")]
L = json.load(open(sys.argv[1])); T = [x for x in L if 'first' in x]; n = int(sys.argv[2]) if len(sys.argv) > 2 else 40; rows = []
for i, x in enumerate(T):
    if not re.match(r"«click!", x['text']): continue
    im = Image.open(io.BytesIO(base64.b64decode(x['jpg']))).convert("RGB").resize((1280, 736)); a = np.asarray(im, dtype=np.int16)
    blue = (a[:, :, 2] > 200) & (a[:, :, 0] < 130) & (a[:, :, 1] > 120) & (a[:, :, 1] < 210); ys, xs = np.nonzero(blue[100:690]); ys = ys + 100
    if len(xs) < 40 or xs.max() - xs.min() > 40: continue
    rows.append((i, x, im, (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2, (xs.max() - xs.min()) / 2 + 1, (ys.max() - ys.min()) / 2 + 1))
step = max(1, len(rows) // n); rows = rows[::step][:n]; hit = low = ours_hit = 0
enc = lambda s: tink._tok.encode(s, add_special_tokens=False)
for i, x, im, cx, cy, rx, ry in rows:
    pre, post = x['asked'].split("<|content_image|><|unused_200054|>")              # (one screenshot in the prompt: the newest)
    b = io.BytesIO(); im.save(b, "JPEG", quality=95)
    p = tinker.ModelInput(chunks=[tinker.types.EncodedTextChunk(tokens=enc(pre + "<|content_image|>")), tinker.types.ImageChunk(data=b.getvalue(), format="jpeg", expected_tokens=608), tinker.types.EncodedTextChunk(tokens=enc(post))])
    r = tink._sc.sample(p, NS, tinker.types.SamplingParams(max_tokens=16, temperature=TEMP, top_p=0.95 if TEMP else 1.0)).result()
    o = tuple(map(int, re.match(r"«click!(\d+),(\d+)", x['text']).groups())); oh = abs(o[0] - cx) <= rx and abs(o[1] - cy) <= ry; ours_hit += oh; marks = []
    for sq in r.sequences:
        text = tink._tok.decode(sq.tokens); m = re.search(r"click!(\d+),(\d+)", text); q = (int(m[1]), int(m[2])) if m else None
        h = q is not None and abs(q[0] - cx) <= rx and abs(q[1] - cy) <= ry; lw = q is not None and not h and 25 <= q[1] - cy <= 60; hit += h; low += lw; marks.append(f"{q} {'HIT' if h else 'ROW LOW' if lw else 'MISS'}")
    print(f"turn {i:3d} square ({cx:.0f},{cy:.0f})  tinker {'; '.join(marks)} | our server: {x['text']} {'hit' if oh else 'ROW LOW' if 25 <= o[1] - cy <= 60 else 'miss'}", flush=True)
print(f"\nour exact prompts on Tinker, temperature {TEMP}: {hit}/{len(rows) * NS} hit, {low} one row low | our live server: {ours_hit}/{len(rows)} hit")
