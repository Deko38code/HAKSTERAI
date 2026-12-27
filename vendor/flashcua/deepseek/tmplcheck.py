"""In the box: the server's chat template vs DeepSeek's reference encoder (encoding.py), on live-like messages; prints the token ids of both."""
import json, sys, urllib.request, base64, io
from PIL import Image
port = sys.argv[1]; b = io.BytesIO(); Image.new("RGB", (64, 64), (200, 200, 200)).save(b, "PNG"); url = "data:image/png;base64," + base64.b64encode(b.getvalue()).decode()
SYS = "You operate a Mac. Coordinates are relative to the screenshot, from 0 to 999."
cases = {
  "live": [{"role": "system", "content": SYS}, {"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": 'Click the "About" link.'}]}, {"role": "assistant", "content": "«"}],
  "live+hist": [{"role": "system", "content": SYS}, {"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": "a"}]}, {"role": "assistant", "content": "«click!1,2»"},
                {"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": "b"}]}, {"role": "assistant", "content": "«"}],
  "chat": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": url}}, {"type": "text", "text": 'Click the "About" link.'}]}]}
out = {}
for k, m in cases.items():
    cont = m[-1]["role"] == "assistant"
    body = dict(model="m", messages=m, add_generation_prompt=not cont, continue_final_message=cont, chat_template_kwargs={"reasoning_effort": "none"})
    r = urllib.request.Request(f"http://127.0.0.1:{port}/tokenize", json.dumps(body).encode(), {"Content-Type": "application/json"})
    ids = json.loads(urllib.request.urlopen(r).read())["tokens"]; c = []
    for t in ids:
        if not (t == 129264 and c and c[-1] == 129264): c.append(t)
    out[k] = c
print(json.dumps(out))
