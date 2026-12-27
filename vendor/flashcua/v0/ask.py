"""One recorded RIL step sent to the running v0 server: a plain OpenAI chat request with PNG screenshots (standard library only)."""
import base64
import json
import sys
import time
import urllib.request
from pathlib import Path

root = Path(sys.argv[1])
ep = root / "v0/.endpoint"
if not ep.exists():
    raise SystemExit("v0 is not serving; start it with v0/serve.sh")
W = root / "ril/workload"
e = json.loads((W / "workload.json").read_text())["episodes"][0]
# the server's chat template passes the text through: the prompt carries its own <|im_start|> markers
parts = [{"type": "text", "text": v} if k == "t" else
         {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode((W / e["frames"][v]).read_bytes()).decode()}}
         for k, v in e["steps"][0]["segments"]]
head = {"Authorization": "Bearer " + (root / "v0/.key").read_text().strip(), "Content-Type": "application/json"}
url = ep.read_text().strip()
model = json.load(urllib.request.urlopen(urllib.request.Request(url + "/v1/models", headers=head), timeout=60))["data"][0]["id"]
body = json.dumps({"model": model, "messages": [{"role": "user", "content": parts}], "max_tokens": 512, "temperature": 0}).encode()
for i in range(2):
    t = time.time()
    r = json.load(urllib.request.urlopen(urllib.request.Request(url + "/v1/chat/completions", body, head), timeout=120))
    print(f"request {i + 1}: {(time.time() - t) * 1e3:.0f} ms over the internet, {len(body) / 1e6:.1f} MB sent, {r['usage']['completion_tokens']} tokens")
print(r["choices"][0]["message"]["content"])
