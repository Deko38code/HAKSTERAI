"""Times live-server-like turns against a running DeepSeek vLLM server (in the dev box: python /w/client.py <port> [n] [effort] [tag]); prints one JSON line a request."""
import base64, io, json, sys, time, urllib.request
from PIL import Image, ImageDraw
port = sys.argv[1]; n = int(sys.argv[2]) if len(sys.argv) > 2 else 6; effort = sys.argv[3] if len(sys.argv) > 3 else "none"; tag = sys.argv[4] if len(sys.argv) > 4 else ""; SIZE = tuple(map(int, sys.argv[5].split("x"))) if len(sys.argv) > 5 else (1280, 736)


def screenshot(seed):
    im = Image.new("RGB", (1280, 736), (236, 238, 242)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1280, 28], fill=(40, 44, 52)); d.text((12, 8), "Files   Edit   View   Go   Window   Help", fill=(230, 230, 230))
    d.rectangle([120, 90, 1160, 660], fill=(255, 255, 255), outline=(180, 180, 190))
    d.rectangle([120, 90, 1160, 124], fill=(222, 226, 232)); d.text((140, 102), f"Untitled document {seed} - Notes", fill=(20, 20, 20))
    for i in range(14): d.text((150, 150 + 32 * i), f"Line {i + 1}: the quick brown fox {seed * 7 + i} jumps over the lazy dog.", fill=(30, 30, 30))
    d.rounded_rectangle([980, 600, 1140, 644], 8, fill=(46, 110, 230)); d.text((1030, 615), "Save", fill=(255, 255, 255))
    return im


def ask(msgs, max_tokens=64, eff=effort):
    body = dict(model="m", messages=msgs, max_tokens=max_tokens, stream=True, temperature=1.0, top_p=1.0, skip_special_tokens=False,
                chat_template_kwargs={"reasoning_effort": eff}, stream_options={"include_usage": True})
    r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    t = time.perf_counter(); first = None; text = ""; usage = None
    with urllib.request.urlopen(r, timeout=600) as s:
        for line in s:
            line = line.strip()
            if not line.startswith(b"data: ") or line == b"data: [DONE]": continue
            m = json.loads(line[6:]); usage = m.get("usage") or usage
            for c in m.get("choices", []):
                d = c["delta"]; piece = (d.get("reasoning_content") or d.get("reasoning") or "") + (d.get("content") or "")
                if piece: first = first or time.perf_counter(); text += piece
    end = time.perf_counter(); k = (usage or {}).get("completion_tokens", 0)
    return dict(ttft_ms=round((first - t) * 1e3, 1) if first else None, total_ms=round((end - t) * 1e3, 1), tokens=k, prompt=(usage or {}).get("prompt_tokens"),
                tok_s=round((k - 1) / (end - first), 1) if first and k > 1 and end > first else None, text=text[:200])


RUN = int(time.time() * 1000) % 10**7                       # (screenshots never seen before by the server: no cache hits)


def img(k):
    b = io.BytesIO(); screenshot(RUN + k).resize(SIZE).save(b, "PNG"); return {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(b.getvalue()).decode()}}


R = lambda name, r: print(json.dumps(dict(tag=tag, name=name, **r)), flush=True)
if effort == "profile":                     # (the server started with --profiler-config): three image turns traced, after three warm ones
    post = lambda w: urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/{w}", b"", method="POST"), timeout=600).read()
    hist = [{"role": "system", "content": "You operate a computer for the user in real time. Each turn you get a screenshot; answer with one short action."}]; effort = "none"
    for k in range(6):
        if k == 3: post("start_profile"); time.sleep(1)
        hist = hist + [{"role": "user", "content": [img(300 + k), {"type": "text", "text": "Where is the Save button?"}]}]; R(f"{'profiled' if k >= 3 else 'warm'} image {k}", ask(hist, 8)); hist.append({"role": "assistant", "content": "(829, 845)"}); time.sleep(.3)
    R("profiled text", ask([{"role": "user", "content": "Say hello in five words."}], 8)); time.sleep(1); post("stop_profile"); sys.exit()
R("warm text", ask([{"role": "user", "content": "Say hello in five words."}], 32))
for k in range(2): R(f"long decode {k}", ask([{"role": "user", "content": f"Write a 200-word story about a lighthouse keeper number {k}."}], 400))
hist = [{"role": "system", "content": "You operate a computer for the user in real time. Each turn you get a screenshot; answer with one short action."}]
for k in range(n):
    hist = hist + [{"role": "user", "content": [img(k), {"type": "text", "text": "Where is the Save button? Answer with its pixel coordinates."}]}]
    r = ask(hist, 48); R(f"turn {k}", r); hist = hist + [{"role": "assistant", "content": r["text"].split("</think>")[-1].split("<｜end▁of▁sentence｜>")[0]}]
R("same image again", ask(hist[:2], 48))
