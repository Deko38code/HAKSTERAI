"""DeepSeek-V4.1-Flash-1214 (MXFP4 experts, FP8 rest, 510.3 GB) from Hugging Face into the rt-vllm-models volume, at /models/hf/deepseek-ai__DeepSeek-V4.1-Flash-1214.
    modal run deepseek/download.py"""
import modal

app = modal.App("rt-deepseek-download")
models = modal.Volume.from_name("rt-vllm-models")
image = modal.Image.debian_slim(python_version="3.12").pip_install("huggingface_hub[hf_xet]>=1.0", "hf_transfer")
REPO, DEST = "deepseek-ai/DeepSeek-V4.1-Flash-1214", "/models/hf/deepseek-ai__DeepSeek-V4.1-Flash-1214"


@app.function(image=image, volumes={"/models": models}, cpu=16, memory=32768, timeout=6 * 3600, region="us-east")
def fetch():
    import os, time
    from huggingface_hub import snapshot_download
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"; t = time.time()
    snapshot_download(REPO, local_dir=DEST, max_workers=32)
    total = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(DEST) for f in fs)
    print(f"{total / 1e9:.1f} GB in {time.time() - t:.0f} s", flush=True); models.commit()


@app.local_entrypoint()
def main():
    fetch.remote()
