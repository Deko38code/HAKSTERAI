"""v0 serving on a Modal B300 (started by v0/serve.sh, which unpacks the pinned sources into $V0_SRC)."""
import io
import json
import os
import secrets
import subprocess
import tarfile
import time
from pathlib import Path

import modal

WORK = "/opt/work"
PY = f"{WORK}/.venv/bin/python"
CUDA = f"{WORK}/.venv/lib/python3.12/site-packages/nvidia/cu13"
EXT = {"TORCH_EXTENSIONS_DIR": "/opt/pear_ext", "CUDA_HOME": CUDA}
KERNELS = f"for i in 1 2 3 4; do FLASHINFER_DISABLE_VERSION_CHECK=1 timeout 400 {PY} -m flashinfer download-kernels && touch {WORK}/kernels.ok && break; done; test -f {WORK}/kernels.ok"

# ---- the model and its server settings
MODEL = "/models/ril/q38_27b_ril_nothink_s260_nvfp4"   # NVFP4 MLPs and LM head, FP8 attention
DRAFT = "/models/ril/v0_dflash2"                       # DFlash2 draft trained on RIL (a copy nothing else writes to)
SPEC = {"method": "dflash", "num_speculative_tokens": 7, "model": DRAFT, "draft_sample_method": "probabilistic"}
GRAPHS = {"prefill_cudagraph_capture_token_sizes": [16, 32, 64, 128, 256, 512, 768, 1024, 1280, 1536, 1792, 1920, *range(2048, 2561, 64),
                                                    2816, 3072, 3328, 3584, 3840, 4096],
          "max_prefill_cudagraph_capture_tokens": 4096, "cudagraph_mm_encoder": True, "encoder_cudagraph_token_budgets": [2040],
          "encoder_cudagraph_max_vision_items_per_batch": 1}
ARGS = ["--chat-template", "/v0/ril/passthrough.jinja", "--chat-template-content-format", "openai",
        "--speculative-config", json.dumps(SPEC), "--compilation-config", json.dumps(GRAPHS),
        "--worker-extension-cls", "pear.deploy.server.worker_extension.DeployWorkerExtension",
        "--prefix-match-unit", "64", "--mm-encoder-attn-backend", "FLASHINFER"]
ENV = {
    "MODEL": MODEL, "RT_BASE": WORK, "RT_PRESET": "cua1080_fast", "RT_DECODE": "0", "MAXLEN": "65536", "MAXSEQS": "1", "GPU": "0",
    "HF_HUB_OFFLINE": "1", "PYTHONPATH": "/pear:/v0/v0",
    # frames: only changed rows sent to the engine, encoder started before the request's bookkeeping
    "VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1", "VLLM_RT_PREENCODE": "1",
    # prefill: the fastest 4-bit matmul variant of a sweep, fused vision kernels, cache matching every 64 tokens
    "VLLM_RT_FP4_PREFILL_TACTIC": "57", "VLLM_RT_FUSED_VIT": "1", "VLLM_RT_FULL_SW_KV": "1",
    # decode: PEAR's megakernel with its draft in 4-bit
    "PEAR_DEPLOY_KERNELS": "pear.models.qwen3_5.deploy.deploy_kernels.Qwen3_5DeployKernels", "PEAR_DEPLOY_LEAN": "0",
    "PEAR_NUM_SMS_DRAFT": "144", "PEAR_LINEAR_BACKEND": "auto", "VLLM_USE_V2_MODEL_RUNNER": "1", "VLLM_DISABLE_COMPILE_CACHE": "1",
    "FLASHINFER_EXTRA_CUDAFLAGS": "-DCCCL_DISABLE_CTK_COMPATIBILITY_CHECK", **EXT,
}

image = modal.Image.debian_slim(python_version="3.12")
if modal.is_local():
    SRC, ROOT = Path(os.environ["V0_SRC"]), Path(os.environ["V0_ROOT"])
    image = (
        image.apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
        .add_local_dir(str(ROOT / "kit"), "/kit", copy=True, ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
        .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
        .run_commands(KERNELS)
        .run_commands(f"{PY} -m ensurepip; {PY} -m pip install ninja")
        .add_local_dir(str(SRC / "pear_run/pear/pear"), "/pear/pear", copy=True, ignore=["**/__pycache__", "**/gui/**"])
        .add_local_file(str(SRC / "ril/build_pear_ext.py"), "/ril/build_pear_ext.py", copy=True)
        .run_commands(f"ln -sf libcudart.so.13 {CUDA}/lib/libcudart.so")
        .run_commands(" ".join(f"{k}={v}" for k, v in EXT.items()) + f" LIBRARY_PATH={CUDA}/lib PATH={WORK}/.venv/bin:{CUDA}/bin:$PATH "
                      f"PYTHONPATH={WORK}/vllm:/pear {PY} /ril/build_pear_ext.py")
        .add_local_dir(str(SRC / "vllm_patch/vllm"), f"{WORK}/vllm/vllm", copy=True)
        .add_local_dir(str(SRC / "ril"), "/v0/ril")
        .add_local_dir(str(SRC / "v0"), "/v0/v0")
    )
app = modal.App("rt-v0", image=image)
models = modal.Volume.from_name("rt-vllm-models")
B300 = dict(gpu="B300", cpu=16, memory=131072, volumes={"/models": models}, max_containers=1)


class Server:
    """The vLLM server as a child process; ready once /health answers."""

    def __init__(self, run: str, extra: list[str], env: dict, probe: list[str]):
        Path(run).mkdir(parents=True, exist_ok=True)
        self.log = Path(run) / "server.log"
        e = {**os.environ, **ENV, **env, "LIBRARY_PATH": f"{CUDA}/lib", "PATH": f"{WORK}/.venv/bin:{CUDA}/bin:" + os.environ["PATH"]}
        self.p = subprocess.Popen([f"{WORK}/vllm/rt_bench/serve.sh", run, *ARGS, *extra], env=e, stdout=self.log.open("w"), stderr=subprocess.STDOUT)
        t0 = time.time()
        while subprocess.run(["curl", "-sf", "-m", "2", *probe], capture_output=True).returncode:
            if self.p.poll() is not None or time.time() - t0 > 900:
                raise RuntimeError("the server did not start:\n" + self.tail(60))
            time.sleep(2)
        self.start_s = time.time() - t0

    def tail(self, n: int = 20) -> str:
        return "\n".join(x[:400] for x in self.log.read_text(errors="replace").splitlines()[-n:])

    def stop(self) -> None:
        self.p.terminate()
        try:
            self.p.wait(30)
        except subprocess.TimeoutExpired:
            self.p.kill()


@app.function(**B300, timeout=int(float(os.environ.get("HOURS", "2")) * 3600) + 1200)
def server(key: str, hours: float):
    """Serve over a public HTTPS tunnel, every path but /health behind the key; yields progress."""
    # (all interfaces: the tunnel does not come in over loopback)
    yield {"say": "B300 up, loading the model (~4 min)"}
    s = Server("/tmp/v0", ["--host", "0.0.0.0", "--port", "8000", "--middleware", "key_guard.KeyGuard"], {"V0_KEY": key}, ["http://127.0.0.1:8000/health"])
    with modal.forward(8000) as tunnel:
        yield {"url": tunnel.url, "start_s": s.start_s}
        end = time.time() + hours * 3600
        while time.time() < end:
            time.sleep(5)
            if s.p.poll() is not None:
                yield {"say": "the server died:\n" + s.tail(40)}
                return
    s.stop()
    yield {"say": f"{hours:g} h are over, stopped"}


@app.function(**B300, timeout=1500)
def benchmark() -> dict:
    """The recorded episodes (3 x 40 steps), client beside the server over a Unix socket, as the baseline was measured."""
    run, sock = "/tmp/v0", "/tmp/vllm.sock"
    s = Server(run, ["--uds", sock], {}, ["--unix-socket", sock, "http://localhost/health"])
    c = subprocess.run([PY, "/v0/ril/ril_replay.py", "--uds", sock, "--out", run, "--workload", "/v0/ril/workload", "--label", "v0", "--turns", "40",
                        "--image-ref", "uuid-ref", "--frame-format", "delta", "--prewarm", "all"], capture_output=True, text=True, timeout=600)
    s.stop()
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        tar.add(run, arcname="run")
    return {"rc": c.returncode, "log": (c.stdout + c.stderr)[-3000:], "start_s": s.start_s, "tar": buf.getvalue()}


@app.local_entrypoint()
def serve():
    root, hours, t0 = Path(os.environ["V0_ROOT"]), float(os.environ["HOURS"]), time.time()
    kf, ep = root / "v0/.key", root / "v0/.endpoint"
    if not kf.exists():
        kf.touch(mode=0o600)
        kf.write_text(secrets.token_urlsafe(32))
    try:
        for m in server.remote_gen(kf.read_text().strip(), hours):
            if "url" in m:
                ep.write_text(m["url"])
                print(f"\nv0 is serving ({time.time() - t0:.0f} s)\n  URL    {m['url']}/v1\n  key    in {kf}\n  model  {MODEL}\n"
                      f"  try    v0/serve.sh ask\n  stop   Ctrl-C (by itself after {hours:g} h)\n", flush=True)
            else:
                print(f"[{time.time() - t0:4.0f} s] {m['say']}", flush=True)
    finally:
        ep.unlink(missing_ok=True)


@app.local_entrypoint()
def bench():
    import sys
    sys.path.insert(0, str(SRC / "v0"))
    import report
    r = benchmark.remote()
    out = ROOT / "ril/out/runs" / time.strftime("v0_%m%d_%H%M%S")
    out.mkdir(parents=True)
    with tarfile.open(fileobj=io.BytesIO(r["tar"]), mode="r:gz") as tar:
        for m in tar.getmembers():
            if m.isfile():
                (out / Path(m.name).name).write_bytes(tar.extractfile(m).read())
    if r["rc"]:
        raise SystemExit(f"the replay failed (files in {out}):\n{r['log']}")
    print(f"server start {r['start_s']:.0f} s, files in {out}\n" + report.compare(out, SRC / "v0/baseline.json"))
