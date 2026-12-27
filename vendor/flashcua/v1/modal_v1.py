"""v1 serving on a Modal B300 (started by v1/serve.sh, which unpacks the pinned sources into $V1_SRC)."""
import io
import json
import os
import secrets
import subprocess
import tarfile
import time
from pathlib import Path

import modal

COMMIT = "ba1a4f28d5e46f10b253fa0ab5e3c7db346d90e5"    # = v1/VLLM_BASE
WHEEL = f"https://wheels.vllm.ai/{COMMIT}/vllm-0.36.0rc1.dev40%2Bg{COMMIT[:9]}-cp311-abi3-manylinux_2_28_x86_64.whl"
V = "/opt/venv"
PY = f"{V}/bin/python"
SITE = f"{V}/lib/python3.12/site-packages"
CUDA = f"{SITE}/nvidia/cu13"
PATHS = f"PATH={V}/bin:{CUDA}/bin:$PATH CUDA_HOME={CUDA} LIBRARY_PATH={CUDA}/lib"

# ---- the model and its server settings
MODEL = "/models/hf/RadixArk__Qwen4-35B-A3B-NVFP4"     # NVFP4 experts, bf16 dense layers (the megakernel packs them to FP8 itself)
TOK = "/models/ril/q38_27b_ril_nothink_s260_nvfp4"     # v0's tokenizer and processor: the same ids, and it renders our chat template
TOKENS = 6                                             # of a verify step: 5 drafts and the last sampled token; the megakernel is built for it
SPEC = {"method": "mtp", "num_speculative_tokens": TOKENS - 1, "index_share_for_mtp_iteration": True, "draft_lm_head_quantization": "nvfp4",
        "use_local_argmax_reduction": True}
GRAPHS = {"cudagraph_mm_encoder": True, "encoder_cudagraph_token_budgets": [2040], "encoder_cudagraph_max_vision_items_per_batch": 1,
          "max_prefill_cudagraph_capture_tokens": 4096,
          "prefill_cudagraph_capture_token_sizes": [16, 32, 64, 128, 256, 512, 768, 1024, 1280, 1536, 1792, 1920, *range(2048, 2561, 64),
                                                    2816, 3072, 3328, 3584, 3840, 4096]}
J = lambda o: json.dumps(o, separators=(",", ":"))
ARGS = ["--trust-remote-code", "--limit-mm-per-prompt", J({"image": 64}), "--max-model-len", "65536", "--kv-cache-dtype", "fp8",
        "--attention-config.indexer_kv_dtype", "fp8", "--tokenizer-mode", "hf", "--chat-template", "/ril/passthrough.jinja",
        "--chat-template-content-format", "openai", "--max-num-seqs", "1", "--max-num-batched-tokens", "4096", "--encoder-cache-size", "49152",
        "--prefix-match-unit", "64", "--compilation-config", J(GRAPHS), "--speculative-config", J(SPEC), "--engram-config", J({"cpu_offload": False}),
        "--mm-encoder-attn-backend", "FLASHINFER", "--gpu-memory-utilization", "0.6"]
ENV = {
    # frames: only changed rows sent to the engine, encoder started before the request's bookkeeping, fused vision kernels
    "VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1", "VLLM_RT_PREENCODE": "1", "VLLM_RT_FUSED_VIT": "1",
    # decode: the verify step as 11 persistent launches, drafts from the 98,304 first tokens and the special ones, greedy tokens by exact candidates
    "VLLM_Q4_MONO": "1", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1",
}
RUN = {"HF_HUB_OFFLINE": "1", "VLLM_ENGINE_READY_TIMEOUT_S": "1500", "Q4K_DIR": "/kern", "Q4K_LIB": "/opt/q4k/libq4k.so", "PYTHONPATH": "/v1"}

# GPU=B300 or B200 (another chip version of the kernels: sm_103a against sm_100a); by default either, whichever Modal gives first; in the container, the GPU it is on
GPU = os.environ.get("GPU", "any")
if not modal.is_local():
    try: GPU = "B200" if "B200" in subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=20).stdout else "B300"
    except Exception: pass
ARCHS = {"B300": ["103a"], "B200": ["100a"], "any": ["103a", "100a"]}[GPU]

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates", "libnuma1")
    .pip_install("uv")
    .run_commands(f"uv venv --python 3.12 {V}",
                  f"UV_HTTP_TIMEOUT=900 uv pip install --python {V}/bin/python '{WHEEL}' --extra-index-url https://download.pytorch.org/whl/cu130 --index-strategy unsafe-best-match",
                  f"uv pip install --python {V}/bin/python tiktoken orjson pillow numpy ninja pip 'nvidia-cuda-nvcc>=13.0,<13.1' 'nvidia-cuda-crt>=13.0,<13.1' 'nvidia-nvvm>=13.0,<13.1'",
                  f"ln -sf libcudart.so.13 {CUDA}/lib/libcudart.so; {CUDA}/bin/nvcc --version | tail -2; ls {CUDA} {CUDA}/include | head -20",
                  f"{V}/bin/python -c \"import torch; print('torch', torch.__version__, torch.version.cuda); assert torch.version.cuda\"")
    .run_commands(f"for i in 1 2 3 4; do FLASHINFER_DISABLE_VERSION_CHECK=1 timeout 600 {V}/bin/python -m flashinfer download-kernels && touch /opt/kernels.ok && break; done; test -f /opt/kernels.ok")
)
if modal.is_local():
    SRC, ROOT = Path(os.environ["V1_SRC"]), Path(os.environ["V1_ROOT"])
    image = (
        image.add_local_dir(str(SRC / "q4/kern"), "/kern", copy=True)
        .run_commands(f"mkdir -p /opt/q4k && {PATHS} nvcc -O3 -std=c++20 --shared -Xcompiler -fPIC {" ".join(f"-gencode arch=compute_{a},code=sm_{a}" for a in ARCHS)} -cudart shared -I/kern "
                      f"'-DQ4K_TS=C({TOKENS})' /kern/mk.cu -o /opt/q4k/libq4k.so")
        # Mac video must decode before a worker can be advertised as ready.
        .run_commands(f"uv pip install --python {PY} --only-binary :all: --no-deps av==19.1.0",
                      f"{PY} -c \"import av; av.CodecContext.create('hevc', 'r')\"")
        .add_local_dir(str(SRC / "vllm_patch/vllm"), f"{SITE}/vllm", copy=True)
        .add_local_dir(str(SRC / "ril"), "/ril")
        .add_local_dir(str(SRC / "v1"), "/v1")
    )
app = modal.App("rt-v1", image=image)
models = modal.Volume.from_name("rt-vllm-models")
B300 = dict(gpu=["B300", "B200"] if GPU == "any" else GPU, cpu=16, memory=196608, volumes={"/models": models}, max_containers=1)
CACHE = Path("/models/v1_kernel_cache.tar.gz" if GPU == "B300" else f"/models/v1_kernel_cache_{GPU}.tar.gz")         # kernels vLLM and FlashInfer compile on the first start


def serving_dir(processor: str = TOK) -> str:
    """The checkpoint with v0's tokenizer and processor files. Qwen4's own tokenizer ignores chat templates: it wraps a rendered prompt into
    another chat turn and opens a <think> block."""
    d = Path("/tmp/model/Qwen4-35B-A3B")
    d.mkdir(parents=True)
    text = lambda f: f.name.startswith(("tokeniz", "tiktoken", "encoding_", "processing_", "processor_", "preprocessor_", "video_preprocessor", "chat_template",
                                        "vocab.", "merges.", "special_tokens", "added_tokens"))
    for src, want in ((MODEL, False), (processor, True)):
        for f in Path(src).iterdir():
            if text(f) == want:
                (d / f.name).symlink_to(f)
    return str(d)


class Server:
    """The vLLM server as a child process; ready once /health answers."""

    def __init__(self, run: str, extra: list[str], env: dict, probe: list[str]):
        Path(run).mkdir(parents=True, exist_ok=True)
        self.log = Path(run) / "server.log"
        if CACHE.exists():
            subprocess.run(f"mkdir -p /root/.cache && tar -xzf {CACHE} -C /root/.cache", shell=True)
        e = {**os.environ, **RUN, **ENV, **env, "CUDA_HOME": CUDA, "LIBRARY_PATH": f"{CUDA}/lib", "PATH": f"{V}/bin:{CUDA}/bin:" + os.environ["PATH"]}
        self.p = subprocess.Popen([f"{V}/bin/vllm", "serve", serving_dir(), *ARGS, *extra], env=e, stdout=self.log.open("w"), stderr=subprocess.STDOUT)
        t0 = time.time()
        while subprocess.run(["curl", "-sf", "-m", "2", *probe], capture_output=True).returncode:
            if self.p.poll() is not None or time.time() - t0 > 1500:
                raise RuntimeError("the server did not start:\n" + self.tail(60))
            time.sleep(2)
        self.start_s = time.time() - t0

    def keep_kernels(self) -> None:
        """Save the compiled kernels, once."""
        if not CACHE.exists():
            subprocess.run(f"tar -czf /tmp/cache.tar.gz -C /root/.cache . && cp /tmp/cache.tar.gz {CACHE}", shell=True)
            models.commit()

    def tail(self, n: int = 20) -> str:
        return "\n".join(x[:400] for x in self.log.read_text(errors="replace").splitlines()[-n:])

    def stop(self) -> None:
        self.p.terminate()
        try:
            self.p.wait(30)
        except subprocess.TimeoutExpired:
            self.p.kill()


@app.function(**B300, timeout=int(float(os.environ.get("HOURS", "2")) * 3600) + 1800)
def server(key: str, hours: float):
    """Serve over a public HTTPS tunnel, every path but /health behind the key; yields progress."""
    # (all interfaces: the tunnel does not come in over loopback)
    yield {"say": "B300 up, loading the model (~2-4 min)"}
    s = Server("/tmp/v1run", ["--host", "0.0.0.0", "--port", "8000", "--middleware", "key_guard.KeyGuard"], {"V1_KEY": key}, ["http://127.0.0.1:8000/health"])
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


@app.function(**B300, timeout=2400)
def benchmark() -> dict:
    """The recorded episodes (3 x 40 steps), client beside the server over a Unix socket, as the baseline was measured."""
    run, sock = "/tmp/v1run", "/tmp/vllm.sock"
    s = Server(run, ["--uds", sock], {}, ["--unix-socket", sock, "http://localhost/health"])
    c = subprocess.run([PY, "/ril/ril_replay.py", "--uds", sock, "--out", run, "--workload", "/ril/workload", "--label", "v1", "--turns", "40",
                        "--image-ref", "uuid-ref", "--frame-format", "delta", "--prewarm", "all", "--max-tokens", "160"], capture_output=True, text=True, timeout=600)
    s.keep_kernels()
    s.stop()
    mhz = max([float(x.split(":")[1]) for x in open("/proc/cpuinfo") if x.startswith("cpu MHz")] or [0])
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        tar.add(run, arcname="run")
    return {"rc": c.returncode, "log": (c.stdout + c.stderr)[-3000:], "start_s": s.start_s, "mhz": mhz, "tar": buf.getvalue()}


@app.local_entrypoint()
def serve():
    root, hours, t0 = Path(os.environ["V1_ROOT"]), float(os.environ["HOURS"]), time.time()
    kf, ep = root / "v1/.key", root / "v1/.endpoint"
    if not kf.exists():
        kf.touch(mode=0o600)
        kf.write_text(secrets.token_urlsafe(32))
    try:
        for m in server.remote_gen(kf.read_text().strip(), hours):
            if "url" in m:
                ep.write_text(m["url"])
                print(f"\nv1 is serving ({time.time() - t0:.0f} s)\n  URL    {m['url']}/v1\n  key    in {kf}\n  model  {MODEL}\n"
                      f"  try    v1/serve.sh ask\n  stop   Ctrl-C (by itself after {hours:g} h)\n", flush=True)
            else:
                print(f"[{time.time() - t0:4.0f} s] {m['say']}", flush=True)
    finally:
        ep.unlink(missing_ok=True)


@app.local_entrypoint()
def bench():
    import sys
    sys.path.insert(0, str(SRC / "v1"))
    import report
    r = benchmark.remote()
    out = ROOT / "q4/out/runs" / time.strftime("v1_%m%d_%H%M%S")
    out.mkdir(parents=True)
    with tarfile.open(fileobj=io.BytesIO(r["tar"]), mode="r:gz") as tar:
        for m in tar.getmembers():
            if m.isfile():
                (out / Path(m.name).name).write_bytes(tar.extractfile(m).read())
    if r["rc"]:
        raise SystemExit(f"the replay failed (files in {out}):\n{r['log']}")
    print(f"server start {r['start_s']:.0f} s, host CPU at {r['mhz']:.0f} MHz (the baseline's: 3,085), files in {out}\n" + report.compare(out, SRC / "v1/baseline.json"))
