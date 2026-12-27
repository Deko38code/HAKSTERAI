"""The RIL no-think 27B model on Modal B300s: every configuration on a GPU of its own, in parallel.

The image is the kit's (kit/modal_app.py: our vLLM build, stock vLLM with the profiler, both checkpoints); the RIL
workload, its client and the pass-through chat template are mounted at /ril.

    RIL_ONLY=ril_ours,ril_suffix8 modal run ril/modal_ril.py
Each job's run directory lands in ril/out/runs/<name>.
"""
import io
import json
import os
import subprocess
import tarfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
KIT = HERE.parent / "kit"
WORK = "/opt/work"
# FlashInfer's prebuilt kernels, part of the image (a download at job start once timed out and cost 5 GPU-minutes)
KERNELS = f"for i in 1 2 3 4; do FLASHINFER_DISABLE_VERSION_CHECK=1 timeout 400 {WORK}/.venv/bin/python -m flashinfer download-kernels && touch {WORK}/kernels.ok && break; done; test -f {WORK}/kernels.ok"

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True,
                   ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
    .run_commands(KERNELS)
    .add_local_dir(str(HERE / "workload"), "/ril/workload")
    .add_local_file(str(HERE / "ril_replay.py"), "/ril/ril_replay.py")
    .add_local_file(str(HERE / "passthrough.jinja"), "/ril/passthrough.jinja")
    .add_local_file(str(HERE / "frame_codec.py"), "/ril/frame_codec.py")
    .add_local_file(str(HERE / "overlay_mtp.py"), "/ril/overlay_mtp.py")
    .add_local_file(str(HERE / "kernel_times.py"), "/ril/kernel_times.py")
)
# The kit image contains 9595499. Mount the same Python updates as v0 serving.
if modal.is_local():
    import sys
    sys.path.insert(0, str(HERE.resolve().parent))
    from tools.prepare import overlay
    _delta = overlay("v0") / "vllm"
    image = image.add_local_dir(str(_delta), "/ril/patch/vllm")
# PEAR's decode megakernel (mit-han-lab/pear, Apache-2.0, with our 148-SM fixes) on our vLLM branch: its sources beside
# the kit, its CUDA extensions compiled on a CPU machine for the B300's architecture
MK_ENV = {"TORCH_EXTENSIONS_DIR": "/opt/pear_ext", "CUDA_HOME": f"{WORK}/.venv/lib/python3.12/site-packages/nvidia/cu13"}
mk_image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True,
                   ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
    .run_commands(KERNELS)
    .run_commands(f"{WORK}/.venv/bin/python -m ensurepip; {WORK}/.venv/bin/python -m pip install ninja")
    .add_local_dir(str(HERE.parent / "pear_run/pear/pear"), "/pear/pear", copy=True, ignore=["**/__pycache__", "**/gui/**"])
    .add_local_file(str(HERE / "build_pear_ext.py"), "/ril/build_pear_ext.py", copy=True)
    .run_commands(f"ln -sf libcudart.so.13 {MK_ENV['CUDA_HOME']}/lib/libcudart.so")
    .run_commands(" ".join(f"{k}={v}" for k, v in MK_ENV.items()) + f" LIBRARY_PATH={MK_ENV['CUDA_HOME']}/lib" + f" PATH={WORK}/.venv/bin:{MK_ENV['CUDA_HOME']}/bin:$PATH "
                  f"PYTHONPATH={WORK}/vllm:/pear {WORK}/.venv/bin/python /ril/build_pear_ext.py")
)
if modal.is_local():
    for _l, _r in (("workload", "/ril/workload"),): mk_image = mk_image.add_local_dir(str(HERE / _l), _r)
    for _f in ("ril_replay.py", "passthrough.jinja", "frame_codec.py", "overlay_mtp.py", "kernel_times.py"): mk_image = mk_image.add_local_file(str(HERE / _f), f"/ril/{_f}")
    mk_image = mk_image.add_local_dir(str(_delta), "/ril/patch/vllm")
app = modal.App("rt-ril", image=image)
models = modal.Volume.from_name("rt-vllm-models")

M = "/models/ril/q38_27b_ril_nothink_s260"
TPL = "--chat-template /ril/passthrough.jinja --chat-template-content-format openai"
RAW = ["--image-ref", "uuid-ref", "--frame-format", "raw"]
SPEC = lambda cfg: f"{TPL} --speculative-config {json.dumps(cfg, separators=(',', ':'))}"
DRAFT = "/models/hf/incoai__Qwen3.8-27B-DFlash2"
# name -> (source tree, environment of the server, client arguments)
# Ours: lossless delta frames from the client, only the changed rows passed to the engine and rebuilt on the GPU, the
# vision encoder launched ahead of the engine step's bookkeeping. Replies are identical to raw frames.
DELTA = ["--image-ref", "uuid-ref", "--frame-format", "delta"]
RT = {"RT_PRESET": "cua1080_fast", "VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1"}
M4 = M + "_nvfp4"          # ril/modal_quant27.py: NVFP4 MLPs and LM head, FP8 attention (the layout of nvidia/Qwen3.8-27B-NVFP4)
SUFFIX = SPEC({"method": "suffix", "num_speculative_tokens": 8})
DFLASH = SPEC({"method": "dflash", "num_speculative_tokens": 7, "model": DRAFT})


def _ours(model: str, serve: str = TPL, extra_env: dict | None = None, client: list | None = None):
    return ("vllm", {"MODEL": model, **RT, "SERVE_ARGS": serve, **(extra_env or {})}, DELTA + (client or []))

MTP_T = os.environ.get("RIL_MTP_FILE", "/models/ril/mtp_v2/best.safetensors")

# finer prefill graph sizes around one screenshot (2,048 .. 2,560 tokens every 64, instead of 256)
SIZES = [16, 32, 64, 128, 256, 512, 768, 1024, 1280, 1536, 1792, 1920, *range(2048, 2561, 64), 2816, 3072, 3328, 3584, 3840, 4096]


def _cc(**extra):
    return "--compilation-config " + json.dumps({"prefill_cudagraph_capture_token_sizes": SIZES, "max_prefill_cudagraph_capture_tokens": 4096,
        "cudagraph_mm_encoder": True, "encoder_cudagraph_token_budgets": [2040], "encoder_cudagraph_max_vision_items_per_batch": 1, **extra}, separators=(",", ":"))


def _best(args: str = "", cc: dict | None = None, env: dict | None = None):
    """The best lossless setup so far (pre-warming, 64-token cache matching, fine graph sizes), plus a variation."""
    return _ours(M4, f"{TPL} --prefix-match-unit 64 {_cc(**(cc or {}))} {args}".strip(),
                 extra_env={"RT_DECODE": "8", "RT_DECODE_HEAD": "none", "VLLM_RT_PREENCODE": "1", "MAXSEQS": os.environ.get("RIL_MAXSEQS", "4"), **(env or {})}, client=["--prewarm", "all"])


KC = lambda **k: "--kernel-config " + json.dumps(k, separators=(",", ":"))
PF0 = {"VLLM_RT_FP4_PREFILL_TACTIC": "57", "VLLM_RT_FUSED_VIT": "1", "VLLM_RT_FULL_SW_KV": "1"}
SWEEP = {
    # the prefill kernels: gated norm fused, conv and its follow-up fused, the swept 4-bit GEMM variant; the trained drafters
    "pf_mtp6": _best(args="--mm-encoder-attn-backend FLASHINFER", env={"RT_DECODE": "6", "RIL_MTP": MTP_T, "VLLM_RT_FP4_PREFILL_TACTIC": "57", "VLLM_RT_FUSED_VIT": "1"}),
    "pf_dfC": _ours(M4, SPEC({"method": "dflash", "num_speculative_tokens": 7, "model": "/models/ril/dflash2_v1/best"}) + f" --prefix-match-unit 64 {_cc()} --mm-encoder-attn-backend FLASHINFER",
                    extra_env={"VLLM_RT_PREENCODE": "1", "MAXSEQS": "4", **PF0}, client=["--prewarm", "all", "--episodes", "1", "--turns", "8"]),
    "pf_dfT": _ours(M4, SPEC({"method": "dflash", "num_speculative_tokens": 7, "model": "/models/ril/dflash2_v1/best"}) + f" --prefix-match-unit 64 {_cc()} --mm-encoder-attn-backend FLASHINFER",
                    extra_env={"VLLM_RT_PREENCODE": "1", "MAXSEQS": "4", **PF0}, client=["--prewarm", "all"]),
    **{f"bt_mtp{n}": _best(args="--mm-encoder-attn-backend FLASHINFER", env={"RT_DECODE": str(n), "RIL_MTP": MTP_T}) for n in (6, 8, 12)},
    "bt_mtp8u": _best(args="--mm-encoder-attn-backend FLASHINFER"),
    "sw_fine": _best(),
    "sw_compile": _best(cc={"compile_mm_encoder": True}, args=KC(linear_backend="flashinfer_trtllm")),
    "sw_cutlass": _best(args=KC(linear_backend="cutlass") + " --mm-encoder-attn-backend FLASHINFER"),
    "sw_cutedsl": _best(args=KC(linear_backend="flashinfer_cutedsl") + " --mm-encoder-attn-backend TORCH_SDPA"),
    "pf_trace": _best(args='--mm-encoder-attn-backend FLASHINFER --profiler-config {"profiler":"torch","torch_profiler_dir":"/tmp/trace","torch_profiler_with_stack":false}',
                      env={"RT_DECODE": "6", "RIL_MTP": MTP_T, "VLLM_RT_FP4_PREFILL_TACTIC": "57", "VLLM_RT_FUSED_VIT": "1", "RIL_TRACE": "1", "VLLM_SERVER_DEV_MODE": "1"}),
    "sw_trace": _best(args='--mm-encoder-attn-backend FLASHINFER --profiler-config {"profiler":"torch","torch_profiler_dir":"/tmp/trace","torch_profiler_with_stack":false}',
                      env={"RIL_TRACE": "1", "VLLM_SERVER_DEV_MODE": "1"}),
}

PLAN = {
    "ril_base": ("wt-base", {"MODEL": M, "SERVE_ARGS": TPL}, []),                       # stock vLLM, PNG frames
    "ril_ours": _ours(M, client=["--score-steps", "3"]),
    "ril_ours_b": _ours(M),                                                             # the same again: do replies repeat?
    "ril_ahead": _ours(M, extra_env={"VLLM_RT_PREENCODE": "1"}),                        # + the frame sent ahead of its request
    "ril_suffix8": _ours(M, SUFFIX),
    "ril_mtp8": _ours(M, extra_env={"RT_DECODE": "8"}),
    "ril_dflash2": _ours(M, DFLASH),
    "ril4_ours": _ours(M4, client=["--score-steps", "3"]),
    "ril4_suffix8": _ours(M4, SUFFIX),
    "ril4_mtp8": _ours(M4, extra_env={"RT_DECODE": "8", "RT_DECODE_HEAD": "none"}),
    "ril4_dflash2": _ours(M4, DFLASH),
    # the MTP head trained on RIL
    **{f"ril_mtpT{n}": _ours(M, extra_env={"RT_DECODE": str(n), "RIL_MTP": MTP_T}) for n in (6, 8, 12)},
    **{f"ril4_mtpT{n}": _ours(M4, extra_env={"RT_DECODE": str(n), "RT_DECODE_HEAD": "none", "RIL_MTP": MTP_T,
                                            "VLLM_RT_PREENCODE": "1"}) for n in (6, 8, 12)},
    "ril4_layers": _ours(M4, extra_env={"VLLM_RT_PROFILE_FINE": "1"}),                  # GPU time per layer type
    # the known part of the next prompt prefilled while the action runs; and the cache matched every 64 tokens, not 576
    "ril4_warm": _ours(M4, extra_env={"RT_DECODE": "8", "RT_DECODE_HEAD": "none", "VLLM_RT_PREENCODE": "1"}, client=["--prewarm", "all"]),
    "ril4_warm64": _ours(M4, TPL + " --prefix-match-unit 64", extra_env={"RT_DECODE": "8", "RT_DECODE_HEAD": "none", "VLLM_RT_PREENCODE": "1"},
                         client=["--prewarm", "all"]),
    "ril4_mtp8_ahead": _ours(M4, extra_env={"RT_DECODE": "8", "RT_DECODE_HEAD": "none", "VLLM_RT_PREENCODE": "1"}),
    "ril4_trace": _ours(M4, TPL + ' --prefix-match-unit 64 --profiler-config {"profiler":"torch","torch_profiler_dir":"/tmp/trace","torch_profiler_with_stack":false}',
                        extra_env={"RT_DECODE": "8", "RT_DECODE_HEAD": "none", "VLLM_RT_PREENCODE": "1", "RIL_TRACE": "1", "VLLM_SERVER_DEV_MODE": "1"},
                        client=["--prewarm", "all"]),
    **SWEEP,
    "ril4_ahead": _ours(M4, extra_env={"VLLM_RT_PREENCODE": "1"}),
    "ril4_ahead_suffix8": _ours(M4, SUFFIX, extra_env={"VLLM_RT_PREENCODE": "1"}),
}

def _sh(cmd, env=None, timeout=None):
    p = subprocess.run(cmd, shell=True, env=env, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout + p.stderr


def _job(name: str, tree: str, env: dict, client_args: list, turns: int = 40) -> dict:
    """One configuration: start the server, replay the RIL episodes, return the run directory."""
    t0 = time.time()
    gpu = _sh("nvidia-smi --query-gpu=name,memory.total --format=csv,noheader")[1].strip()
    _sh(f"test -f {WORK}/kernels.ok || timeout 300 {WORK}/.venv/bin/vllm download-kernels > {WORK}/kernels.log 2>&1")
    e = {**os.environ, "RT_BASE": WORK, "MAXLEN": "65536", "GPU": "0", "PORT": "8031", "HF_HUB_OFFLINE": "1",
         "RT_DECODE": "0", **env}
    args = " ".join(["--workload", "/ril/workload", "--turns", str(turns), *client_args])
    if env.get("RIL_MTP"):      # serve the model with a trained MTP head (ril/train_mtp.py)
        rc, log = _sh(f"{WORK}/.venv/bin/python /ril/overlay_mtp.py {env['MODEL']} {env['RIL_MTP']} /tmp/model_mtp")
        if rc:
            return {"name": name, "rc": rc, "gpu": gpu, "seconds": time.time() - t0, "log": log[-4000:], "tar": b""}
        e["MODEL"] = "/tmp/model_mtp"
    if env.get("DRAFT_LAYERS"):  # (debugging) the draft reading other layers of the target
        _sh(f"mkdir -p /tmp/draft && ln -sf {DRAFT}/* /tmp/draft/ && rm /tmp/draft/config.json")
        c = json.loads(Path(f"{DRAFT}/config.json").read_text()); c["dflash_config"]["target_layer_ids"] = [int(x) for x in env["DRAFT_LAYERS"].split(",")]
        Path("/tmp/draft/config.json").write_text(json.dumps(c))
    run, sock = f"{WORK}/runs/{name}", "/tmp/vllm.sock"
    # (Modal's sandbox moves loopback TCP at ~64 MB/s: an 8.4 MB raw frame takes 130 ms; a Unix socket 24 ms)
    script = f"""
set -uo pipefail
SRC={WORK}/{tree}; RUN={run}; PY={WORK}/.venv/bin/python
mkdir -p "$RUN"; rm -f "$RUN"/events.*.jsonl "$RUN/client.json" {sock}
[ "{tree}" = vllm ] && cp -r /ril/patch/vllm/. "$SRC/vllm/"
"$SRC/rt_bench/serve.sh" "$RUN" ${{SERVE_ARGS:-}} --uds {sock} > "$RUN/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT
for i in $(seq 1 600); do
  curl -sf -m 2 --unix-socket {sock} http://localhost/health >/dev/null && break
  kill -0 $SERVER 2>/dev/null || {{ echo "server died"; tail -60 "$RUN/server.log"; exit 1; }}
  "$PY" -c "import time; time.sleep(2)"
done
echo "server ready after ~$((i*2))s"
"$PY" /ril/ril_replay.py --uds {sock} --out "$RUN" --label "{name}" {args} || exit 1
"$PY" "$SRC/rt_bench/build_dashboard.py" "$RUN" > /dev/null 2>&1 || echo "dashboard not built"
if [ -n "${{RIL_TRACE:-}}" ]; then   # kernel-level trace of a few steps, after the timed replay
  curl -s -m 60 -X POST --unix-socket {sock} http://localhost/start_profile; echo " start_profile"
  "$PY" /ril/ril_replay.py --uds {sock} --out /tmp/traced --label trace {args} --episodes 1 --turns ${{RIL_TRACE_TURNS:-10}} --warmup 0 --score-steps 0 | tail -3
  curl -s -m 900 -X POST --unix-socket {sock} http://localhost/stop_profile; echo " stop_profile"
  cp $(ls -S /tmp/trace/rank0*.gz | head -1) "$RUN/trace.json.gz"; "$PY" /ril/kernel_times.py /tmp/trace > "$RUN/kernels.txt" 2>&1; tail -5 "$RUN/kernels.txt"
fi
"""
    Path("/tmp/run.sh").write_text(script)
    try:
        rc, log = _sh("bash /tmp/run.sh", env=e, timeout=2400)
    except subprocess.TimeoutExpired as ex:
        rc, log = 124, f"timed out: {ex}"
    buf = io.BytesIO()
    run_dir = Path(WORK) / "runs" / name
    if run_dir.exists():
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            tar.add(run_dir, arcname=name)
    return {"name": name, "rc": rc, "gpu": gpu, "seconds": time.time() - t0, "log": log[-9000:], "tar": buf.getvalue()}


@app.function(gpu="B300", cpu=16, memory=131072, timeout=2700, volumes={"/models": models})
def job(name: str, tree: str, env: dict, client_args: list, turns: int = 40) -> dict:
    return _job(name, tree, env, client_args, turns)


@app.function(gpu="B300", cpu=32, memory=131072, timeout=1500, volumes={"/models": models})
def job_script(src: str, args: str = "", patch: bool = True) -> str:
    """A stand-alone measurement script, with our vLLM tree and its packages."""
    Path("/tmp/script.py").write_text(src)
    if patch: _sh(f"cp -r /ril/patch/vllm/. {WORK}/vllm/vllm/")
    _sh(f"test -f {WORK}/kernels.ok || timeout 300 {WORK}/.venv/bin/vllm download-kernels > {WORK}/kernels.log 2>&1")
    rc, log = _sh(f"cd {WORK}/vllm && PYTHONPATH={WORK}/vllm {WORK}/.venv/bin/python /tmp/script.py {args}", env={**os.environ, "HF_HUB_OFFLINE": "1"}, timeout=1300)
    return f"rc={rc}\n{log}"


@app.function(gpu="B300", cpu=16, memory=131072, timeout=1500, volumes={"/models": models}, image=mk_image)
def job_mk(name: str, tree: str, env: dict, client_args: list, turns: int = 40) -> dict:
    return _job(name, tree, {**MK_ENV, "PYTHONPATH": "/pear", **env,
                             "LIBRARY_PATH": f"{MK_ENV['CUDA_HOME']}/lib",
                             "PATH": f"{WORK}/.venv/bin:{MK_ENV['CUDA_HOME']}/bin:" + os.environ["PATH"]}, client_args, turns)


MK = {"PEAR_DEPLOY_KERNELS": "pear.models.qwen3_5.deploy.deploy_kernels.Qwen3_5DeployKernels", "VLLM_USE_V2_MODEL_RUNNER": "1",
      "FLASHINFER_EXTRA_CUDAFLAGS": "-DCCCL_DISABLE_CTK_COMPATIBILITY_CHECK", "VLLM_DISABLE_COMPILE_CACHE": "1", "PEAR_NUM_SMS_DRAFT": "144", "PEAR_DEPLOY_LEAN": "0", "MAXSEQS": "1", "VLLM_RT_PREENCODE": "1"}
DF2T = "/models/ril/dflash2_v1/best"       # the DFlash2 draft trained on RIL (ril/train_dflash2.py)


def _mk_args(draft: str = DRAFT, extra: str = "") -> str:
    spec = {"method": "dflash", "num_speculative_tokens": 7, "model": draft, "draft_sample_method": "probabilistic"}
    return (SPEC(spec) + " --worker-extension-cls pear.deploy.server.worker_extension.DeployWorkerExtension " + extra).strip()


MK_ARGS = _mk_args()
MK_BEST = f"--prefix-match-unit 64 {_cc()} --mm-encoder-attn-backend FLASHINFER"
PF = {"VLLM_RT_FP4_PREFILL_TACTIC": "57", "VLLM_RT_FUSED_VIT": "1", "VLLM_RT_FULL_SW_KV": "1"}  # the swept 4-bit GEMM variant, fused vision kernels, 64-token matching
MKV = {**MK, **PF, "PEAR_WATCHDOG_S": "50", "PEAR_LINEAR_BACKEND": "auto"}
# (fix: as rep*, which failed on 3 of 10 servers, plus the block-count fix alone; fin: the shipped configuration)
MK_PLAN = {**{f"fix{i}": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50", "VLLM_RT_NANCHECK": "1", "VLLM_RT_GDN_SMALL": "16"}, client=["--prewarm", "all"]) for i in range(8)},
           **{f"fin{i}": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env=MKV, client=["--prewarm", "all"]) for i in range(8)},
           **{f"val{i}": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MKV, **({"VLLM_RT_NANCHECK": "1"} if i < 7 else {})}, client=["--prewarm", "all"]) for i in range(10)},
           **{f"nan{i}": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50", "VLLM_RT_NANCHECK": "1"}, client=["--prewarm", "all", "--episodes", "1", "--turns", "4"]) for i in range(4)},
           **{f"rep{i}": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50", "VLLM_RT_NANCHECK": "1"}, client=["--prewarm", "all"]) for i in range(6)},
           "final": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50"}, client=["--prewarm", "all"]),
           "final_trace": _ours(M4, _mk_args(DF2T, MK_BEST + ' --profiler-config {"profiler":"torch","torch_profiler_dir":"/tmp/trace","torch_profiler_with_stack":false}'),
                                extra_env={**MK, **PF, "RIL_TRACE": "1", "RIL_TRACE_TURNS": "15", "VLLM_SERVER_DEV_MODE": "1"}, client=["--prewarm", "all"]),
           "mkA": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "VLLM_RT_FULL_SW_KV": "0", "PEAR_WATCHDOG_S": "50", "PEAR_DRAFT_TEMPERATURE": "0.001"}, client=["--prewarm", "all", "--greedy-nucleus"]),
           "mkB": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50"}, client=["--prewarm", "all"]),
           "mkG": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50", "PEAR_DRAFT_TEMPERATURE": "0.001"}, client=["--prewarm", "all", "--greedy-nucleus"]),
           "mkT": _ours(M4, _mk_args(DF2T, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50"}, client=["--prewarm", "all"]),
           "mk0": _ours(M4, _mk_args(DRAFT, MK_BEST), extra_env={**MK, **PF, "PEAR_WATCHDOG_S": "50"}, client=["--prewarm", "all"]),
           "ril4_mk": _ours(M4, MK_ARGS, extra_env={**MK, "PEAR_WATCHDOG_S": "50"}, client=["--prewarm", "all"]),
           "mk_dbg": _ours(M4, MK_ARGS, extra_env={**MK, "PEAR_DBG_DIR": f"{WORK}/runs/mk_dbg"}, client=["--episodes", "1", "--turns", "2"]),
           "mk_dbg2": _ours(M4, MK_ARGS.replace(DRAFT, "/tmp/draft"), extra_env={**MK, "PEAR_DBG_DIR": f"{WORK}/runs/mk_dbg2", "DRAFT_LAYERS": "0,1,2,3,4"},
                           client=["--episodes", "1", "--turns", "2"])}


# The path before the GPU (transfer, parsing, image decode, hand-off to the engine) does not depend on the model:
# measured with the kit's Qwen3.5-4B.
@app.function(gpu=os.environ.get("IO_GPU", "B300"), cpu=16, memory=65536, timeout=1500)
def job_small(name: str, tree: str, env: dict, client_args: list, turns: int = 40) -> dict:
    return _job(name, tree, env, client_args, turns)


S4 = f"{WORK}/model"
IO = lambda fmt, extra="": ("vllm", {"MODEL": S4, "RT_PRESET": "cua1080_fast", "SERVE_ARGS": (TPL + " " + extra).strip()},
                             ["--image-ref", "uuid-ref", "--frame-format", fmt, "--max-tokens", "48"])
IO_PLAN = {
    "io_raw": IO("raw"),
    "io_delta": IO("delta"),
    "io_delta_shm": IO("delta", "--mm-processor-cache-type shm"),
}
# round 2: only the changed rows cross from the API process to the engine
for _n, _mode in (("io_delta2", "1"), ("io_delta3", "gpu"), ("io_delta4", "1"), ("io_delta5", "gpu")):
    IO_PLAN[_n] = (IO("delta")[0], {**IO("delta")[1], "VLLM_RT_TENSOR_DELTA": _mode}, IO("delta")[2])
# round 4: the vision encoder launched ahead of the engine step's bookkeeping
IO_PLAN["io_delta5"] = (IO("delta")[0], {**IO("delta")[1], "VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1"},
                        IO("delta")[2])
# round 5: the frame sent to the engine ahead of its request
RT_ALL = {"VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1", "VLLM_RT_PREENCODE": "1"}
IO_PLAN["io_ahead"] = (IO("delta")[0], {**IO("delta")[1], **RT_ALL}, IO("delta")[2])
IO_PLAN["io_ahead_b"] = IO_PLAN["io_ahead"]
IO_PLAN["io_delta5_b"] = IO_PLAN["io_delta5"]
# the frame-ahead path with the engine rebuilding frames on the CPU (is the difference tied to GPU-side rebuilding?)
IO_PLAN["io_ahead_cpu"] = (IO("delta")[0], {**IO("delta")[1], **RT_ALL, "VLLM_RT_TENSOR_DELTA": "1"}, IO("delta")[2])


@app.local_entrypoint()
def main():
    out = HERE / "out"
    (out / "runs").mkdir(parents=True, exist_ok=True)
    plan = dict(PLAN)
    if os.environ.get("RIL_PLAN"):
        plan.update({k: tuple(v) for k, v in json.loads(Path(os.environ["RIL_PLAN"]).read_text()).items()})
    only = set(filter(None, os.environ.get("RIL_ONLY", "").split(",")))
    if only:
        plan = {k: v for k, v in plan.items() if k in only}
    turns = int(os.environ.get("TURNS", "40"))
    t0, total = time.time(), 0.0
    with ThreadPoolExecutor(max_workers=16) as pool:
        futs = {pool.submit(job.remote, name, tree, env, cargs, turns): name for name, (tree, env, cargs) in plan.items()}
        futs.update({pool.submit(job_mk.remote, name, tree, env, cargs, turns): name
                     for name, (tree, env, cargs) in MK_PLAN.items() if name in only})
        futs.update({pool.submit(job_small.remote, name, tree, env, cargs, turns): name
                     for name, (tree, env, cargs) in IO_PLAN.items() if name in only})
        for fut in as_completed(futs):
            name = futs[fut]
            try:
                r = fut.result()
            except Exception as ex:  # noqa: BLE001
                print(f"[{time.time() - t0:6.0f}s] {name}: FAILED to run: {ex!r}"[:400], flush=True)
                continue
            total += r["seconds"]
            (out / f"{name}.log").write_text(r["log"])
            if r["tar"]:
                with tarfile.open(fileobj=io.BytesIO(r["tar"]), mode="r:gz") as tar:
                    tar.extractall(out / "runs")
            lines = [l for l in r["log"].splitlines() if l.startswith(("server ready", "server died", "wrote", "score "))]
            print(f"[{time.time() - t0:6.0f}s] {name}: rc={r['rc']} gpu_s={r['seconds']:.0f} {r['gpu']} | "
                  + " | ".join(lines)[:500], flush=True)
    print(f"GPU seconds used by this plan: {total:.0f} ({total / 3600:.2f} GPU-hours)")


@app.local_entrypoint()
def script(path: str, args: str = ""):
    print(job_script.remote(Path(path).read_text(), args))
