"""Run a megakernel harness script from ../megakernel on a Modal GPU.

    KIT_GPU=B300 modal run modal_mk.py --script mk_chain.py
"""
import os
import subprocess
from pathlib import Path

import modal

KIT = Path(__file__).resolve().parent
WORK = "/opt/work"
GPU = os.environ.get("KIT_GPU", "B300")
image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True,
                   ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
    .run_commands(f"{WORK}/.venv/bin/python -m ensurepip && {WORK}/.venv/bin/python -m pip install cupy-cuda13x")
    .add_local_dir(str(KIT.parent / "megakernel"), "/mk", copy=True, ignore=["mk_gemv", "*.json", "__pycache__"])
)
app = modal.App("rt-megakernel", image=image)


@app.function(gpu=GPU, cpu=8, memory=65536, timeout=1200)
def run(script: str, args: str) -> str:
    cu = f"{WORK}/.venv/lib/python3.12/site-packages/nvidia/cu13"
    env = dict(os.environ, CUDA_PATH=cu, CUDA_HOME=cu, LD_LIBRARY_PATH=f"{cu}/lib:" + os.environ.get("LD_LIBRARY_PATH", ""),
               PATH=f"{cu}/bin:{WORK}/.venv/bin:" + os.environ["PATH"])
    try:
        p = subprocess.run(f"{WORK}/.venv/bin/python /mk/{script} {args}", shell=True, env=env, capture_output=True,
                           text=True, timeout=1000)
        return p.stdout[-12000:] + ("\n--- stderr ---\n" + p.stderr[-6000:] if p.returncode else "")
    except subprocess.TimeoutExpired as e:
        return f"TIMED OUT\n{(e.stdout or b'').decode(errors='replace')[-8000:]}\n{(e.stderr or b'').decode(errors='replace')[-3000:]}"


@app.local_entrypoint()
def main(script: str = "mk_chain.py", args: str = f"{WORK}/model"):
    print(run.remote(script, args))
