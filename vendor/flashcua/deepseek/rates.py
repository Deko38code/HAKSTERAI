"""In the box: prefill and decode rates of a server.  python rates.py <port>
prefill: cold text-only prompts of 2k / 8k / 16k tokens, max_tokens 1 (time to the first token, the slope between sizes = tokens/s);
image: one 1600x896 screenshot (882 tokens) cold, after a cached text prefix; decode: 600 tokens of free text, streamed, rate after the first token."""
import json, sys, time, uuid, urllib.request, base64, io, statistics as st
from PIL import Image
port = sys.argv[1]; URL = f"http://127.0.0.1:{port}/v1/chat/completions"
def post(body, stream=False):
    return urllib.request.urlopen(urllib.request.Request(URL, json.dumps(body).encode(), {"Content-Type": "application/json"}), timeout=600)
def ttft(messages, salt):
    t = time.perf_counter(); json.loads(post(dict(model="m", messages=messages, max_tokens=1, temperature=0, chat_template_kwargs={"reasoning_effort": "none"}, cache_salt=salt)).read()); return (time.perf_counter() - t) * 1e3
words = lambda n: " ".join(f"w{i % 997}" for i in range(n))       # (about 2 tokens a word)
for n in (1000, 4000, 8000):
    ts = [ttft([{"role": "user", "content": words(n)}], uuid.uuid4().hex) for _ in range(4)]
    body = dict(model="m", messages=[{"role": "user", "content": words(n)}], add_generation_prompt=True, chat_template_kwargs={"reasoning_effort": "none"})
    k = json.loads(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/tokenize", json.dumps(body).encode(), {"Content-Type": "application/json"})).read())["count"]
    print(f"text prefill, cold: {k:6d} tokens  {st.median(ts):6.1f} ms  ({k / st.median(ts) * 1e3:8.0f} tokens/s overall)", flush=True)
im = Image.new("RGB", (1600, 896)); px = im.load()
for x in range(0, 1600, 7):
    for y in range(0, 896, 5): px[x, y] = ((x * 7) % 256, (y * 3) % 256, (x + y) % 256)
def img(seed):
    b = io.BytesIO(); j = im.copy(); j.putpixel((seed % 1600, 0), (seed % 256, 1, 2)); j.save(b, "PNG"); return "data:image/png;base64," + base64.b64encode(b.getvalue()).decode()
pre = [{"role": "system", "content": words(1500)}]; salt = uuid.uuid4().hex; ttft(pre + [{"role": "user", "content": "hi"}], salt)
ts = [ttft(pre + [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": img(int(time.time() * 1000) + i)}}, {"type": "text", "text": "What is on the screen?"}]}], salt) for i in range(6)]
print(f"one new 1600x896 screenshot after a cached 3k-token prefix: {st.median(ts):.1f} ms (ViT + 882-token prefill + HTTP)", flush=True)
for _ in range(2):
    t0 = time.perf_counter(); first = None; n = 0
    r = post(dict(model="m", messages=[{"role": "user", "content": "Write a long story about a lighthouse keeper."}], max_tokens=600, temperature=0, stream=True, stream_options={"include_usage": True}, chat_template_kwargs={"reasoning_effort": "none"}, cache_salt=uuid.uuid4().hex))
    for line in r:
        line = line.decode().strip()
        if not line.startswith("data:") or line == "data: [DONE]": continue
        o = json.loads(line[5:])
        if o.get("usage"): n = o["usage"]["completion_tokens"]
        if o.get("choices") and o["choices"][0].get("delta", {}).get("content") and first is None: first = time.perf_counter()
    t1 = time.perf_counter(); print(f"decode: {n} tokens, {(n - 1) / (t1 - first):.0f} tokens/s after the first token (time to first {1e3 * (first - t0):.0f} ms)", flush=True)
