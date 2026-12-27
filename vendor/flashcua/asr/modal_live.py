"""Live speech to text on a Modal B300 (started by asr/serve.sh)."""
import json, os, secrets, subprocess, time, urllib.request
from pathlib import Path
import modal

HERE = Path(__file__).resolve().parent
image = (
    modal.Image.debian_slim(python_version="3.12").apt_install("libsndfile1", "git")
    .pip_install("torch==2.12.0", index_url="https://download.pytorch.org/whl/cu130")
    .pip_install("transformers>=5.13.0", "safetensors", "tokenizers", "soundfile", "numpy", "pyarrow", "huggingface_hub[hf_xet]", "librosa", "rapidfuzz")
    .pip_install("mistral_common[audio]==1.11.5", "accelerate", "peft", "PyYAML").pip_install("aiohttp")
)
if modal.is_local():
    for source in sorted((HERE / "x2").glob("*.py")):
        image = image.add_local_file(str(source), "/asr/x2/" + source.name)
app = modal.App("rt-asr-live", image=image); vol = modal.Volume.from_name("rt-asr")


@app.function(gpu="B300", cpu=8, memory=65536, timeout=int(float(os.environ.get("HOURS", "1")) * 3600) + 900, volumes={"/v": vol})
def server(key: str, hours: float, at: str):
    """Serve over a public HTTPS tunnel, every path but /health behind the key; yields progress."""
    yield {"say": "B300 up, loading the model"}
    log = open("/tmp/log", "w"); p = subprocess.Popen(["python", "-u", "/asr/x2/server.py"], env={**os.environ, "ASR_KEY": key, "WRITE_AT": at}, stdout=log, stderr=log)
    def ok():
        try: return urllib.request.urlopen("http://127.0.0.1:8000/health", timeout=2).status == 200
        except Exception: return False
    while not ok():
        if p.poll() is not None: yield {"say": "the server died:\n" + open("/tmp/log").read()[-3000:]}; return
        time.sleep(0.5)
    with modal.forward(8000) as t:
        yield {"url": t.url}; end = time.time() + hours * 3600
        while time.time() < end:
            time.sleep(2)
            if p.poll() is not None: yield {"say": "the server died:\n" + open("/tmp/log").read()[-3000:]}; return
    p.terminate(); yield {"say": f"{hours:g} h are over, stopped"}


@app.local_entrypoint()
def serve():
    hours, t0 = float(os.environ.get("HOURS", "1")), time.time(); kf, ep = HERE / ".key", HERE / ".endpoint"
    if not kf.exists(): kf.touch(mode=0o600); kf.write_text(secrets.token_urlsafe(32))
    try:
        for m in server.remote_gen(kf.read_text().strip(), hours, os.environ.get("WRITE_AT", "0.03")):
            if "url" in m: ep.write_text(m["url"]); print(f"\nlistening ({time.time() - t0:.0f} s)\n  URL   {m['url'].replace('https', 'wss', 1)}/listen   (key in {kf})\n  try   asr/serve.sh say <audio file>\n  stop  Ctrl-C (by itself after {hours:g} h)\n", flush=True)
            else: print(f"[{time.time() - t0:4.0f} s] {m['say']}", flush=True)
    finally: ep.unlink(missing_ok=True)
