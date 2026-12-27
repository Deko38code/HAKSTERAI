"""One new screenshot per request at a range of sizes, after the same cached text: the GPU time of the vision encoder and of the prefill by resolution.

    python res_sweep.py --uds /tmp/vllm.sock --out /tmp/run/x       (in the container; the times come from the server's event log, q4/res_table.py)
"""
import argparse, base64, http.client, io, json, os, socket, sys, time
from pathlib import Path
sys.path.insert(0, "/ril")
from ril_replay import smart_resize
from PIL import Image
SIZES = [(640, 360), (960, 540), (1280, 720), (1600, 900), (1920, 1080), (2560, 1440), (3200, 1800), (3840, 2160)]
ap = argparse.ArgumentParser(); ap.add_argument("--uds"); ap.add_argument("--out"); ap.add_argument("--label", default=""); ap.add_argument("--repeat", type=int, default=16); a = ap.parse_args()
W = Path("/ril/workload"); EP = json.loads((W / "workload.json").read_text())["episodes"]; step = EP[0]["steps"][0]; now = time.monotonic_ns


class Conn(http.client.HTTPConnection):
    def connect(self): self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.sock.settimeout(120); self.sock.connect(a.uds)


c = Conn("localhost", timeout=120); c.request("GET", "/v1/models"); model = json.loads(c.getresponse().read())["data"][0]["id"]
frames = [W / f for ep in EP for f in ep["frames"]]; rows, k = [], 0
for rnd in range(2):  # twice through all sizes, so that a drift over the run would show
    for w0, h0 in SIZES if rnd == 0 else SIZES[::-1]:
        h, w = smart_resize(h0, w0)
        for i in range(a.repeat // 2 + 2):
            raw = Image.open(frames[k % len(frames)]).resize((w, h)).convert("RGB").tobytes(); k += 1
            img = {"type": "image_url", "image_url": {"url": f"data:image/x-raw-rgb;width={w};height={h};base64," + base64.b64encode(raw).decode()}, "uuid": f"sweep-{os.getpid()}-{k}"}
            body = json.dumps({"model": model, "messages": [{"role": "user", "content": [{"type": "text", "text": v} if t == "t" else img for t, v in step["segments"]]}], "max_tokens": 1, "temperature": 0.0}).encode()
            # the text before the image is prepared between actions, as in serving: its state is then in the cache and the action only adds the image
            c.request("POST", "/v1/chat/completions", body=json.dumps({"model": model, "messages": [{"role": "user", "content": [{"type": "text", "text": step["segments"][0][1]}]}], "max_tokens": 1, "temperature": 0.0}).encode(), headers={"Content-Type": "application/json"}); c.getresponse().read(); time.sleep(0.05)
            t0 = now(); c.request("POST", "/v1/chat/completions", body=body, headers={"Content-Type": "application/json"}); r = c.getresponse(); d = r.read(); t1 = now()
            if r.status != 200: raise SystemExit(f"{w0}x{h0}: HTTP {r.status} {d[:600]!r}")
            u = json.loads(d)["usage"]; rows.append(dict(size=f"{w0}x{h0}", grid=[w, h], image_tokens=w * h // 1024, round=rnd, warm=i >= 2, t0=t0, t1=t1, prompt_tokens=u["prompt_tokens"])); time.sleep(0.15)
        print(f"{w0}x{h0} -> {w}x{h}: {w * h // 1024} image tokens, prompt {u['prompt_tokens']}", flush=True)
Path(a.out).mkdir(parents=True, exist_ok=True); (Path(a.out) / "sweep.json").write_text(json.dumps(rows))
