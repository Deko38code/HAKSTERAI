"""DeepSeek-V4.1-Flash-1214 on four Modal B300s (DS_TP=2 for two), alone: load it, then time requests like the live server's (a 1280x736 screenshot, a few words back).
    modal run deepseek/modal_d.py [--spec 5] [--effort none] [--extra "<more vllm args, a JSON list>"]      (results: deepseek/out/)"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import modal

HERE = Path(__file__).parent
if modal.is_local():
    ROOT = HERE.resolve().parent
    sys.path.insert(0, str(ROOT))
    from tools.prepare import set_live_source
    set_live_source()
sys.path[:0] = [str(HERE), str(HERE / "../v1")] if modal.is_local() else ["/dlive", "/v1"]
import live_d as I

image = I.image.add_local_file(str(HERE / "live_d.py"), "/dlive/live_d.py") if modal.is_local() else I.image
if modal.is_local():
    from deepseek.trace import summarize
    image = image.add_local_file(str(ROOT / "deepseek/trace.py"), "/dlive/benchmark_trace.py")
else:
    from benchmark_trace import summarize
app = modal.App("rt-deepseek-bench", image=image)


def screenshot(seed: int):
    """A desktop-like 1280x736 picture with text, different for each seed."""
    sys.path.append(I.v.SITE); from PIL import Image, ImageDraw                 # (Pillow of the server's Python: the same version)
    im = Image.new("RGB", (1280, 736), (236, 238, 242)); d = ImageDraw.Draw(im); seed += int(time.time()) % 100000
    d.rectangle([0, 0, 1280, 28], fill=(40, 44, 52)); d.text((12, 8), "Files   Edit   View   Go   Window   Help", fill=(230, 230, 230))
    d.rectangle([120, 90, 1160, 660], fill=(255, 255, 255), outline=(180, 180, 190))
    d.rectangle([120, 90, 1160, 124], fill=(222, 226, 232)); d.text((140, 102), f"Untitled document {seed} - Notes", fill=(20, 20, 20))
    for i in range(14): d.text((150, 150 + 32 * i), f"Line {i + 1}: the quick brown fox {seed * 7 + i} jumps over the lazy dog.", fill=(30, 30, 30))
    d.rounded_rectangle([980, 600, 1140, 644], 8, fill=(46, 110, 230)); d.text((1030, 615), "Save", fill=(255, 255, 255))
    return im.resize((1600, 896))                                                 # (the size DeepSeek gets on the live server)


@app.function(**{**I.B300, "max_containers": 1}, region="us-east", timeout=2 * 3600)
def bench(extra: list, spec: int, effort: str, n: int, profile: bool = False):
    import base64, io, threading, urllib.request
    e = {**os.environ, **I.RUN, **I.ENV, "CUDA_HOME": I.CUDA, "LIBRARY_PATH": f"{I.CUDA}/lib", "PATH": f"{I.V}/bin:{I.CUDA}/bin:" + os.environ["PATH"], "PYTHONUNBUFFERED": "1"}
    if I.CACHE.exists(): subprocess.run(f"mkdir -p /root/.cache && tar -xzf {I.CACHE} -C /root/.cache", shell=True)
    a = list(I.ARGS)
    if spec >= 0:                                                 # (-1: the draft's own block size)
        i = a.index("--speculative-config")
        if spec: a[i + 1] = json.dumps({**I.SPEC, "num_speculative_tokens": spec})
        else: del a[i:i + 2]
    a += [str(x) for x in extra]
    if profile: a += ["--profiler-config", json.dumps({"profiler": "torch", "torch_profiler_dir": "/tmp/prof", "torch_profiler_with_stack": False, "torch_profiler_use_gzip": False, "active_iterations": 400})]
    print("vllm serve", I.M, *a, flush=True); t0 = time.time()
    log = open("/tmp/serve.log", "w"); p = subprocess.Popen([f"{I.V}/bin/vllm", "serve", I.M, "--port", "8000", "--served-model-name", "m", *a], env=e, stdout=log, stderr=subprocess.STDOUT)
    tail = lambda k: "\n".join(Path("/tmp/serve.log").read_text(errors="replace").splitlines()[-k:])
    stop = threading.Event()
    def gpu():
        while not stop.wait(30): print(f"[{time.time() - t0:5.0f} s] " + subprocess.run("nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader | tr '\n' ' '", shell=True, capture_output=True, text=True).stdout + "| " + tail(1)[:200], flush=True)
    threading.Thread(target=gpu, daemon=True).start()
    while True:
        time.sleep(2)
        if p.poll() is not None: stop.set(); return dict(error="the server died", log=Path("/tmp/serve.log").read_text(errors="replace"))
        try: urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=2); break
        except Exception: pass
    load = time.time() - t0; print(f"ready in {load:.0f} s", flush=True)
    if not I.CACHE.exists():                                         # the kernels compiled on this first start, for the next ones
        subprocess.run(f"tar -czf /tmp/cache.tar.gz -C /root/.cache . && cp /tmp/cache.tar.gz {I.CACHE}", shell=True); I.v.models.commit(); print("kernel cache saved", flush=True)

    def ask(msgs, max_tokens=64, eff=effort):
        body = dict(model="m", messages=msgs, max_tokens=max_tokens, stream=True, temperature=1.0, top_p=1.0, skip_special_tokens=False,
                    chat_template_kwargs={"reasoning_effort": eff}, stream_options={"include_usage": True})
        r = urllib.request.Request("http://127.0.0.1:8000/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
        t = time.perf_counter(); first = None; text = ""; usage = None; times = []
        with urllib.request.urlopen(r, timeout=600) as s:
            for line in s:
                line = line.strip()
                if not line.startswith(b"data: ") or line == b"data: [DONE]": continue
                m = json.loads(line[6:]); usage = m.get("usage") or usage
                for c in m.get("choices", []):
                    d = c["delta"]; piece = (d.get("reasoning_content") or d.get("reasoning") or "") + (d.get("content") or "")
                    if piece:
                        now = time.perf_counter(); first = first or now; times.append(now); text += piece
        end = time.perf_counter(); k = (usage or {}).get("completion_tokens", 0)
        return dict(ttft_ms=round((first - t) * 1e3, 1) if first else None, total_ms=round((end - t) * 1e3, 1), tokens=k, prompt=(usage or {}).get("prompt_tokens"),
                    tok_s=round((k - 1) / (end - first), 1) if first and k > 1 and end > first else None, text=text[:300])
    img = lambda k: {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode((lambda b: (screenshot(k).save(b, "PNG"), b.getvalue())[1])(io.BytesIO())).decode()}}
    sysmsg = {"role": "system", "content": "You operate a computer for the user in real time. Each turn you get a screenshot; answer with one short action."}
    out = dict(load_s=round(load), args=a, runs=[])
    R = lambda name, r: (out["runs"].append(dict(name=name, **r)), print(name, json.dumps(r), flush=True))
    R("warm text", ask([{"role": "user", "content": "Say hello in five words."}], 32))
    if profile:                                                     # where a turn's time goes: a trace of three turns with a new screenshot each, on the GPUs
        words = lambda k: " ".join(f"w{k}x{i}" for i in range(350))                     # (about 700 new tokens, no picture: the same amount of prefill without the vision encoder)
        for k in range(3): R(f"text 700 tokens {k}", ask([{"role": "user", "content": words(k)}], 8))
        hist = [sysmsg]
        for k in range(3):
            hist = hist + [{"role": "user", "content": [img(100 + k), {"type": "text", "text": "Where is the Save button?"}]}]; R(f"warm image {k}", ask(hist, 8)); hist.append({"role": "assistant", "content": "«click!1060,622»"})
        post = lambda w: urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:8000/{w}", b"", method="POST"), timeout=600).read()
        post("start_profile"); time.sleep(1)
        for k in range(3):
            hist = hist + [{"role": "user", "content": [img(200 + k), {"type": "text", "text": "Where is the Save button?"}]}]; R(f"profiled image {k}", ask(hist, 8)); hist.append({"role": "assistant", "content": "«click!1060,622»"}); time.sleep(.3)
        time.sleep(1); post("stop_profile"); time.sleep(5)
        out["traces"] = [summarize(str(f)) for f in sorted(Path("/tmp/prof").rglob("*.json*"))]
        for t in out["traces"]: print(t, flush=True)
        stop.set(); out["log"] = Path("/tmp/serve.log").read_text(errors="replace"); p.terminate(); return out
    R("long decode", ask([{"role": "user", "content": "Write a 200-word story about a lighthouse."}], 400))
    R("long decode 2", ask([{"role": "user", "content": "Write a 200-word story about a robot gardener."}], 400))
    hist = [sysmsg]
    for k in range(n):                                           # a growing session: each turn one new screenshot, the earlier ones stay (as in the live server)
        hist = hist + [{"role": "user", "content": [img(k), {"type": "text", "text": "Where is the Save button? Answer with its pixel coordinates."}]}]
        r = ask(hist, 48); R(f"turn {k}", r)
        hist = hist + [{"role": "assistant", "content": r["text"].split("</think>")[-1].split("<｜end▁of▁sentence｜>")[0]}]
    R("same image again", ask(hist[:2], 48))
    R("thinking minimal", ask(hist[:2], 200, "minimal"))
    stop.set(); out["log"] = Path("/tmp/serve.log").read_text(errors="replace"); out["gpu"] = subprocess.run("nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv,noheader", shell=True, capture_output=True, text=True).stdout
    p.terminate(); return out


@app.function(cpu=4, memory=16384, volumes={"/models": I.v.models}, timeout=900)
def check():
    """Without a GPU: the image's vLLM imports DeepSeek V4.1 with our changes over it, and reads its configuration."""
    out = subprocess.run([I.PY, "-c", f"""
import json, vllm, importlib, transformers
print('vllm', vllm.__file__, 'transformers', transformers.__version__)
for m in ('vllm.models.deepseek_v41', 'vllm.models.deepseek_v41.common.mm_preprocess', 'vllm.v1.serial_utils', 'vllm.multimodal.media.image'):
    importlib.import_module(m); print('import ok', m)
from vllm.transformers_utils.config import get_config
c = get_config('{I.M}', trust_remote_code=False); print(type(c).__name__, getattr(c, 'model_type', None))
"""], capture_output=True, text=True, env={**os.environ, "HF_HUB_OFFLINE": "1"})
    print(out.stdout[-3000:] + out.stderr[-3000:], flush=True)
    out.check_returncode()


@app.local_entrypoint()
def main(spec: int = -1, effort: str = "none", n: int = 6, extra: str = "[]", profile: bool = False):
    r = bench.remote(json.loads(extra), spec, effort, n, profile); d = HERE / "out"; d.mkdir(exist_ok=True); f = d / f"bench_{time.strftime('%m%d_%H%M%S')}.json"
    f.write_text(json.dumps(r, indent=1)); f.with_suffix(".log").write_text(r.get("log", "")); print(r.get("log", "")[-6000:]); print(json.dumps({k: v for k, v in r.items() if k not in ("log", "traces")}, indent=1)); print("\n\n".join(r.get("traces", []))); print("saved", f)
