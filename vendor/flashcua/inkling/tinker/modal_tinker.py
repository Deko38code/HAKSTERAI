"""The live server with Tinker as its engine, on a Modal CPU container (no GPU): the Mac app connects as always (~/live/endpoint.json).
   MAC=my-mac TINKER_API_KEY=... LIVE_KEY=... modal run inkling/tinker/modal_tinker.py [--hours 2] [--idle 30] [--sizes '[[1920,1088]]']"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import modal

HERE = Path(__file__).parent
if modal.is_local():
    ROOT = HERE.parent.parent
    sys.path.insert(0, str(ROOT.resolve()))
    from live.runtime_files import mount
    from tools.prepare import set_live_source
    set_live_source()
sys.path[:0] = [str(HERE.parent), str(HERE.parent.parent / "v1")] if modal.is_local() else ["/ilive", "/v1"]
import live_i as v1  # shared image and model volume

image = v1.image
if modal.is_local():
    image = (image.add_local_file(str(ROOT / "inkling/live_i.py"), "/ilive/live_i.py")
             .add_local_file(str(Path(os.getenv("CARGO_TARGET_DIR", ROOT / ".target")) / "release/liblivenet.so"), "/livenet.so")
             .add_local_file(str(HERE / "engine.py"), "/itk/engine.py").add_local_file(str(HERE / "serve_tinker.py"), "/itk/serve_tinker.py"))
    image = mount(image, rgb=True)
app = modal.App("rt-live-tinker", image=image)
MODEL_DIR = "/models/hf/thinkingmachines__Inkling-2-Small"


@app.function(cpu=8, memory=32768, volumes={"/models": v1.v.models}, region="us-east", timeout=4 * 3600, single_use_containers=True,
              secrets=[modal.Secret.from_dict({"LIVE_KEY": os.environ.get("LIVE_KEY", ""), "TINKER_API_KEY": os.environ.get("TINKER_API_KEY", "")})])
def server(options: dict, hours: float, idle: float):
    run = Path("/tmp/liverun"); run.mkdir(parents=True); (run / "options.json").write_text(json.dumps(options))
    subprocess.run(f"uv pip install -q --python {v1.PY} tinker av==19.1.0 2>&1 | tail -2; cp -r /live /tmp/live", shell=True, check=True)
    e = {**os.environ, "HF_HUB_OFFLINE": "1", "PATH": f"{v1.V}/bin:" + os.environ["PATH"], "LIVENET": "/livenet.so", "PYTHONUNBUFFERED": "1", "CUDA_VISIBLE_DEVICES": ""}
    log = open(run / "server.log", "w"); p = subprocess.Popen([v1.PY, "/itk/serve_tinker.py", str(run), MODEL_DIR], env=e, stdout=log, stderr=subprocess.STDOUT)
    tail = lambda n: "\n".join(x[:300] for x in (run / "server.log").read_text(errors="replace").splitlines()[-n:])
    with modal.forward(9000, unencrypted=True) as t:
        relay = "%s:%d" % t.tcp_socket; t0 = time.time(); seen, sent = False, 0
        while time.time() - t0 < hours * 3600:
            time.sleep(.5)
            if p.poll() is not None: yield dict(error="the server died:\n" + tail(60)); return
            if not seen and (run / "ready").exists(): seen = True; yield dict(ready=relay, log=tail(12))
            for f in sorted(run.glob("session*.json"))[sent:]: sent += 1; yield dict(session=json.loads(f.read_text()), log=tail(8))
            used = run / "active"
            if seen and idle and time.time() - max(x.stat().st_mtime for x in (used, run / "ready") if x.exists()) > idle * 60: yield dict(log=f"nobody connected for {idle:g} minutes"); break
        p.terminate(); yield dict(stopped=True)


@app.local_entrypoint()
def serve(hours: float = 2.0, idle: float = 30.0, sizes: str = "[[1920, 1088]]"):
    sys.path.insert(0, str(HERE.resolve().parents[1]))
    from tools.live_control import save_session, tell_mac
    if not (os.environ.get("MAC") and os.environ.get("LIVE_KEY")):
        raise ValueError("Set MAC and LIVE_KEY before launching")
    d = HERE / ".run"; d.mkdir(exist_ok=True); t0 = time.time(); say = lambda s: print(f"[{time.time() - t0:5.0f} s] {s}", flush=True)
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
