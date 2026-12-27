"""The live server with stock vLLM as its engine: the official vLLM v0.35.0 image (vllm/vllm-openai:v0.35.0), nothing of ours inside vLLM; live/session.py
as it is, through the same bridge as the Tinker run (serve_vllm.py, engine_vllm.py). Two B300s.
   MAC=my-mac LIVE_KEY=... modal run inkling/tinker/modal_stock.py [--hours 2] [--idle 30] [--sizes '[[1920,1088]]']"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import modal

HERE = Path(__file__).parent; ROOT = HERE.parent.parent
image = (modal.Image.from_registry("vllm/vllm-openai:v0.35.0").entrypoint([])
         .run_commands("python3 -m pip install -q av==19.1.0 || uv pip install --system -q av==19.1.0", "python3 -c 'import vllm, av; print(vllm.__version__)'", "ln -sf $(command -v python3) /usr/local/bin/python; python --version; python3 -c 'import sys; print(sys.executable)'")
         .add_local_file(str(Path(os.getenv("CARGO_TARGET_DIR", ROOT / ".target")) / "release/liblivenet.so"), "/livenet.so")
         .add_local_file(str(HERE / "engine.py"), "/itk/engine.py").add_local_file(str(HERE / "engine_vllm.py"), "/itk/engine_vllm.py").add_local_file(str(HERE / "serve_vllm.py"), "/itk/serve_vllm.py"))
if modal.is_local():
    sys.path.insert(0, str(ROOT.resolve()))
    from live.runtime_files import mount
    image = mount(image, rgb=True)
app = modal.App("rt-live-stock", image=image)
MODEL_DIR = "/models/hf/thinkingmachines__Inkling-2-Small"
KW = dict(tensor_parallel_size=2, max_model_len=131072, limit_mm_per_prompt={"image": 256}, max_num_seqs=1, max_num_batched_tokens=4096, gpu_memory_utilization=0.93)


@app.function(gpu="B300:2", cpu=32, memory=393216, volumes={"/models": modal.Volume.from_name("rt-vllm-models")}, region="us-east", timeout=4 * 3600, single_use_containers=True,
              secrets=[modal.Secret.from_dict({"LIVE_KEY": os.environ.get("LIVE_KEY", "")})])
def server(options: dict, hours: float, idle: float):
    run = Path("/tmp/liverun"); run.mkdir(parents=True); (run / "options.json").write_text(json.dumps(options)); subprocess.run("cp -r /live /tmp/live", shell=True, check=True)
    e = {**os.environ, "HF_HUB_OFFLINE": "1", "LIVENET": "/livenet.so", "PYTHONUNBUFFERED": "1", "VLLM_ENGINE_READY_TIMEOUT_S": "1800"}
    log = open(run / "server.log", "w"); p = subprocess.Popen(["python3", "/itk/serve_vllm.py", str(run), MODEL_DIR, json.dumps(KW)], env=e, stdout=log, stderr=subprocess.STDOUT)
    tail = lambda n: "\n".join(x[:300] for x in (run / "server.log").read_text(errors="replace").splitlines()[-n:])
    with modal.forward(9000, unencrypted=True) as t:
        relay = "%s:%d" % t.tcp_socket; t0 = time.time(); seen, sent = False, 0; yield dict(log="up; loading the model (vLLM v0.35.0)")
        while time.time() - t0 < hours * 3600:
            time.sleep(.5)
            if p.poll() is not None: yield dict(error="the server died:\n" + tail(60)); return
            if not seen and (run / "ready").exists(): seen = True; yield dict(ready=relay, log=tail(12))
            for f in sorted(run.glob("session*.json"))[sent:]: sent += 1; time.sleep(.6); yield dict(session=json.loads(f.read_text()), log=tail(8))
            used = run / "active"
            if seen and idle and time.time() - max(x.stat().st_mtime for x in (used, run / "ready") if x.exists()) > idle * 60: yield dict(log=f"nobody connected for {idle:g} minutes"); break
        p.terminate(); yield dict(stopped=True)


@app.local_entrypoint()
def serve(hours: float = 2.0, idle: float = 30.0, sizes: str = "[[1920, 1088]]"):
    sys.path.insert(0, str(HERE.resolve().parents[1]))
    from tools.live_control import save_session, tell_mac
    if not (os.environ.get("MAC") and os.environ.get("LIVE_KEY")):
        raise ValueError("Set MAC and LIVE_KEY before launching")
    d = HERE / ".run_stock"; d.mkdir(exist_ok=True); t0 = time.time(); say = lambda s: print(f"[{time.time() - t0:5.0f} s] {s}", flush=True)
    for m in server.remote_gen({"sizes": json.loads(sizes)}, hours, idle):
        if "ready" in m:
            tell_mac(m["ready"], folder=d, asr="0")
            say(f"ready, endpoint {m['ready']} written to the Mac\n{m['log']}")
        elif "session" in m:
            f = save_session(d, m["session"], None)
            say(f"session saved: {f}\n{m['log']}")
        elif "error" in m: raise SystemExit(m["error"])
        elif "stopped" in m: say("stopped"); return
        elif "log" in m: say("log\n" + m["log"])
