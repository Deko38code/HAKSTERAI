"""Starts a few B300 containers without a model, measures the direct round trip to each from where the app will run, and runs the session's traffic to the closest.
PROBE is the command that runs livenet there, e.g.  PROBE="ut exec @mac ~/live/net/target/release/livenet"   (default: here)"""
import os, subprocess, threading, time
from pathlib import Path
import modal
R = os.environ.get("LIVE_ROOT", str(Path(__file__).resolve().parents[2])); W = os.environ.get("WHICH", "us-east")
binary = str(Path(os.getenv("CARGO_TARGET_DIR", Path(R) / ".target")) / "release/livenet")
app = modal.App("rt-live-net", image=modal.Image.debian_slim(python_version="3.12").add_local_file(binary, "/livenet"))
@app.function(gpu="B300", cpu=4, memory=4096, timeout=240, region=W.split(","), single_use_containers=True)
def far(stop: modal.Dict, k: int):
    p = subprocess.Popen(["/livenet", "serve", "9000"])
    with modal.forward(9000, unencrypted=True) as t:
        yield "%s:%d" % t.tcp_socket
        t0 = time.time()
        while time.time() - t0 < 200 and not stop.get(k): time.sleep(.5)
    p.kill()
@app.local_entrypoint()
def main(n: int = 5, load: bool = True):
    P = os.environ.get("PROBE", binary).split(); sizes = os.environ.get("SIZES", f"{R}/live/net/sizes.txt")
    with modal.Dict.ephemeral() as stop:
        at, gs, t0 = {}, [], time.time()
        def one(k): g = far.remote_gen(stop, k); gs.append(g); at[k] = next(g)
        ts = [threading.Thread(target=one, args=(k,)) for k in range(n)]; [t.start() for t in ts]; [t.join(60) for t in ts]; print(f"{len(at)} containers up after {time.time() - t0:.0f} s", flush=True)
        o = subprocess.run([*P, "probe", *at.values()], capture_output=True, text=True, timeout=60); ms = {}
        for l in o.stdout.splitlines():
            h, _, v = l.partition(" "); print("  ", l, flush=True)
            try: ms[next(k for k, a in at.items() if a == h)] = float(v)
            except (ValueError, StopIteration): pass
        if not ms: print(o.stderr[-800:])
        best = min(ms, key=ms.get) if ms else None; print(f"probed after {time.time() - t0:.0f} s; best {ms.get(best)} ms", flush=True)
        for k in at:
            if k != best: stop[k] = True
        if load and best is not None: o = subprocess.run([*P, "load", at[best], sizes], capture_output=True, text=True, timeout=120); print(o.stdout, o.stderr[-500:])
        if best is not None: stop[best] = True
