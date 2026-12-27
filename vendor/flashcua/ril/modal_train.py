"""Train the MTP head of the merged RIL model on one B300 (ril/train_mtp.py).   modal run ril/modal_train.py"""
import os
from pathlib import Path
import modal
HERE = Path(__file__).resolve().parent; KIT = HERE.parent / "kit"; WORK = "/opt/work"
image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True, ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
    .run_commands(f"{WORK}/.venv/bin/python -m ensurepip; {WORK}/.venv/bin/python -m pip install accelerate ninja && "
                  f"{WORK}/.venv/bin/python -m pip install --no-deps fla-core==0.6.1 flash-linear-attention==0.6.1 einops")
    .add_local_dir(str(HERE / "workload"), "/ril/workload")
    .add_local_file(str(HERE / "train_mtp.py"), "/ril/train_mtp.py")
    .add_local_file(str(HERE / "train_dflash2.py"), "/ril/train_dflash2.py")
)
app = modal.App("rt-ril-train", image=image)
models = modal.Volume.from_name("rt-vllm-models")


@app.function(gpu="B300", cpu=24, memory=131072, timeout=7200, volumes={"/models": models})
def train(args: str, script: str = "train_mtp.py") -> int:
    import subprocess
    py = f"{WORK}/.venv/bin/python"
    subprocess.run("mkdir -p /tmp/data/img && cp /models/ril/train_data/*.json* /tmp/data/ && for t in /models/ril/train_data/images-0*.tar; do tar -xf $t -C /tmp/data/img & done; wait; ls /tmp/data/img | wc -l", shell=True, check=True)
    subprocess.run([py, "-c", "from fla.ops.gated_delta_rule import chunk_gated_delta_rule as f; print('fast linear-attention kernel:', f.__module__)"], check=True)
    env = dict(os.environ, HF_HUB_OFFLINE="1", TOKENIZERS_PARALLELISM="false", PYTORCH_CUDA_ALLOC_CONF="expandable_segments:True",
               PYTHONUNBUFFERED="1", CUDA_HOME=f"{WORK}/.venv/lib/python3.12/site-packages/nvidia/cu13")
    rc = subprocess.run([py, f"/ril/{script}", "--bench", "/tmp/data/bench.json", *args.split()], env=env).returncode
    models.commit()
    return rc


@app.local_entrypoint()
def main(args: str = "--max-minutes 60", script: str = "train_mtp.py"):
    print("train rc", train.remote(args, script))
