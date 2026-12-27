"""Weights for Qwen4-35B-A3B into the Modal volume (CPU machine)."""
import modal
image = modal.Image.debian_slim(python_version="3.12").pip_install("huggingface_hub[hf_xet]")
app = modal.App("rt-q4-dl", image=image)
vol = modal.Volume.from_name("rt-vllm-models")

@app.function(cpu=8, memory=32768, timeout=7200, volumes={"/models": vol}, ephemeral_disk=600 * 1024)
def get(repo: str, rev: str):
    import shutil, time
    from huggingface_hub import snapshot_download
    t = time.time(); d = f"/models/hf/{repo.replace('/', '__')}"
    p = snapshot_download(repo, revision=rev, local_dir="/tmp/m", max_workers=16)
    shutil.copytree(p, d, dirs_exist_ok=True, ignore=shutil.ignore_patterns(".cache")); vol.commit()
    return f"{repo}@{rev} -> {d} in {time.time() - t:.0f} s"

@app.local_entrypoint()
def main():
    import sys, os
    jobs = [tuple(x.split("@")) for x in os.environ["DL"].split(",")]
    for r in get.starmap(jobs, return_exceptions=True): print(r, flush=True)
