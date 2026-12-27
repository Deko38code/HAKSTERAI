"""Geometry check: buttons with unique words at exactly known places on a synthetic screen; DeepSeek points at each (greedy, plain chat, its own point answer).
    python gridtest.py <port> <W>x<H>[,...] [n screens]    -> one JSON line per ask: size, target center and box, the answer"""
import base64, io, json, random, re, sys, urllib.request
from PIL import Image, ImageDraw, ImageFont
port, sizes, n = sys.argv[1], [tuple(map(int, s.split("x"))) for s in sys.argv[2].split(",")], int(sys.argv[3]) if len(sys.argv) > 3 else 2
WORDS = "apple anchor badger banjo cactus candle dahlia dolphin eagle ember falcon fennel garnet gecko harbor hazel iguana indigo jasmine jigsaw kettle koala lantern lemur magnet maple nectar nimbus oyster orchid parrot pepper quartz quill raven rocket saffron salmon tulip tundra umber urchin velvet violin walnut willow yarrow yonder zephyr zinnia".split()
font = lambda s: next((ImageFont.truetype(f, s) for f in ("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/dejavu/DejaVuSans.ttf") if __import__("os").path.exists(f)), ImageFont.load_default())
def screen(W, H, seed):
    rnd = random.Random(seed); im = Image.new("RGB", (W, H), (238, 240, 244)); d = ImageDraw.Draw(im); words = rnd.sample(WORDS, len(WORDS)); out = []
    cols, rows = 6, 7; fs = max(11, round(15 * W / 1280)); f = font(fs)
    for r in range(rows):
        for c in range(cols):
            w = words.pop(); tw = d.textlength(w, font=f); bw, bh = tw + 24, fs + 14
            x0 = (c + .5) * W / cols - bw / 2 + rnd.uniform(-W / cols / 4, W / cols / 4); y0 = (r + .5) * H / rows - bh / 2 + rnd.uniform(-H / rows / 4, H / rows / 4)
            x0, y0 = max(2, min(W - bw - 2, x0)), max(2, min(H - bh - 2, y0))
            d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], 6, fill=(255, 255, 255), outline=(150, 155, 165)); d.text((x0 + 12, y0 + 7), w, fill=(20, 20, 30), font=f)
            out.append(dict(word=w, box=[x0, y0, x0 + bw, y0 + bh]))
    return im, out
def ask(im, word):
    b = io.BytesIO(); im.save(b, "PNG"); url = "data:image/png;base64," + base64.b64encode(b.getvalue()).decode()
    body = dict(model="m", messages=[{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": f'Click the "{word}" button.'}]}],
                max_tokens=24, temperature=0, skip_special_tokens=False, chat_template_kwargs={"reasoning_effort": "none"})
    r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(r, timeout=120).read())["choices"][0]["message"]["content"]
for W, H in sizes:
    for s in range(int(sys.argv[4]) if len(sys.argv) > 4 else 0, n):
        im, els = screen(W, H, s)
        for e in els:
            a = ask(im, e["word"]); m = re.search(r"\[\[(\d+),\s*(\d+)\]\]", a)
            print(json.dumps(dict(W=W, H=H, seed=s, **e, answer=a, pt=[int(m[1]), int(m[2])] if m else None)), flush=True)
