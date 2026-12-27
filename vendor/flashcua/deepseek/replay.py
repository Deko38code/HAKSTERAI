"""Prompts given to DeepSeek-V4.1-Flash-1214, alone on four B300s by default (the cases of a pickle; see replay_in.py).
    modal run deepseek/replay.py --cases <cases.pkl> [--eager-encoder]      (results: deepseek/out/replay_*.json)"""
import json, os, subprocess, sys, time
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
image = I.image.add_local_file(str(HERE / "live_d.py"), "/dlive/live_d.py").add_local_file(str(HERE / "replay_in.py"), "/dlive/replay_in.py") if modal.is_local() else I.image
app = modal.App("rt-deepseek-replay", image=image)

@app.function(**{**I.B300, "max_containers": 1}, region="us-east", timeout=3600)
def replay(cases: bytes, eager_encoder: bool = False, no_spec: bool = False, env: str = "{}"):
    e = {**os.environ, **I.RUN, **I.ENV, "CUDA_HOME": I.CUDA, "LIBRARY_PATH": f"{I.CUDA}/lib", "PATH": f"{I.V}/bin:{I.CUDA}/bin:" + os.environ["PATH"], "PYTHONUNBUFFERED": "1",
         "REPLAY_CONF": json.dumps(dict(model=I.M, spec=I.SPEC, cc=json.loads(I.ARGS[I.ARGS.index("--compilation-config") + 1]) if "--compilation-config" in I.ARGS else {}))}
    if I.CACHE.exists(): subprocess.run(f"mkdir -p /root/.cache && tar -xzf {I.CACHE} -C /root/.cache", shell=True)
    Path("/tmp/cases.pkl").write_bytes(cases)
    if no_spec: e["REPLAY_NO_SPEC"] = "1"
    e.update(json.loads(env))                   # (REPLAY_MNBT, REPLAY_SEQS, REPLAY_NO_PREFIX)
    p = subprocess.run([I.PY, "/dlive/replay_in.py", "/tmp/cases.pkl", "/tmp/out.json"] + (["eager-encoder"] if eager_encoder else []), env=e, capture_output=True, text=True)
    return dict(out=json.loads(Path("/tmp/out.json").read_text()) if Path("/tmp/out.json").exists() else None, log=p.stdout[-200000:] + "\n--- stderr\n" + p.stderr[-200000:])

@app.local_entrypoint()
def main(cases: str, eager_encoder: bool = False, no_spec: bool = False, tag: str = "", env: str = "{}"):
    r = replay.remote(Path(cases).read_bytes(), eager_encoder, no_spec, env); s = time.strftime("%m%d_%H%M%S") + (f"_{tag}" if tag else ""); (HERE / "out").mkdir(exist_ok=True)
    (HERE / f"out/replay_{s}.log").write_text(r["log"]); json.dump(r["out"], open(HERE / f"out/replay_{s}.json", "w"))
    print("log:", HERE / f"out/replay_{s}.log"); print("results:", HERE / f"out/replay_{s}.json" if r["out"] else "none")
