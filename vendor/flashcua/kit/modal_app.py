"""Run the kit on Modal GPUs, every configuration on a GPU of its own, in parallel.

The setup (environment, code, both checkpoints, the trajectory) is baked into the image, which Modal builds on
CPU machines, so GPUs are only billed for the benchmarks.

    KIT_GPU=B300 KIT_OUT=out modal run modal_app.py                  # the default plan
    KIT_PLAN=plan.json modal run modal_app.py                        # a plan of your own (see PLAN below)
Each job's run directory lands in $KIT_OUT/runs/<name> as soon as that job ends.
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

KIT = Path(__file__).resolve().parent
GPU = os.environ.get("KIT_GPU", "B300")
WORK = "/opt/work"

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True,
                   ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
)
app = modal.App("rt-vllm-kit", image=image)
# checkpoints converted by modal_quant.py, at /models/<name>
models = modal.Volume.from_name("rt-vllm-models", create_if_missing=True)

RAW = ["--image-ref", "uuid-ref", "--frame-format", "raw"]
FP4 = f"{WORK}/model_fp4"
# name -> (source tree, environment of the server, client arguments)
PLAN = {
    "real_base": ("wt-base", {}, []),
    "real_ours": ("vllm", {"RT_PRESET": "cua1080_fast"}, RAW),
    "real_ours_mtp6": ("vllm", {"RT_PRESET": "cua1080_fast", "RT_DECODE": "6"}, RAW),
    "real_ours_mtp8": ("vllm", {"RT_PRESET": "cua1080_fast", "RT_DECODE": "8"}, RAW),
    "real_ours_l40s": ("vllm", {"RT_PRESET": "cua1080_fast", "RT_PATH": "l40s"}, RAW),
    "real_ours_l40s_mtp6": ("vllm", {"RT_PRESET": "cua1080_fast", "RT_PATH": "l40s", "RT_DECODE": "6"}, RAW),
    "real4_ours": ("vllm", {"RT_PRESET": "cua1080_fast", "MODEL": FP4}, RAW),
    "real4_ours_mtp6": ("vllm", {"RT_PRESET": "cua1080_fast", "MODEL": FP4, "RT_DECODE": "6"}, RAW),
    "real4_ours_mtp8": ("vllm", {"RT_PRESET": "cua1080_fast", "MODEL": FP4, "RT_DECODE": "8"}, RAW),
}


def _sh(cmd, env=None, timeout=None):
    p = subprocess.run(cmd, shell=True, env=env, capture_output=True, text=True, timeout=timeout)
    return p.returncode, p.stdout + p.stderr


@app.function(gpu=GPU, cpu=16, memory=98304, timeout=2700, volumes={"/models": models})
def job(name: str, tree: str, env: dict, client_args: list, turns: int = 40) -> dict:
    """One configuration: start the server, replay the trajectory, return the run directory."""
    t0 = time.time()
    gpu = _sh("nvidia-smi --query-gpu=name,memory.total,compute_cap --format=csv,noheader")[1].strip()
    # FlashInfer's precompiled kernels need the GPU to pick the right set (best effort)
    _sh(f"timeout 300 {WORK}/.venv/bin/vllm download-kernels > {WORK}/kernels.log 2>&1")
    # KIT_HF: extra Hugging Face repos this job needs (draft models), fetched to /opt/work/hf/<org>__<name>
    hf_log = ""
    for repo in filter(None, env.get("KIT_HF", "").split(",")):
        hf_log += _sh(f"{WORK}/.venv/bin/hf download {repo} --local-dir {WORK}/hf/{repo.replace('/', '__')} 2>&1 | tail -2")[1]
    e = {**os.environ, "RT_BASE": WORK, "MODEL": f"{WORK}/model", "MAXLEN": "65536", "GPU": "0", "PORT": "8031",
         "CLIENT": "cua_replay.py", "HF_HUB_OFFLINE": "1", "RT_DECODE": "0", **env}
    args = " ".join(["--episode", f"{WORK}/episode", "--turns", str(turns), *client_args])
    try:
        rc, log = _sh(f"{WORK}/{tree}/rt_bench/run_profile.sh {name} {args}", env=e, timeout=2400)
    except subprocess.TimeoutExpired as ex:
        rc, log = 124, f"timed out: {ex}"
    buf = io.BytesIO()
    run_dir = Path(WORK) / "runs" / name
    if run_dir.exists():
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            tar.add(run_dir, arcname=name)
    return {"name": name, "rc": rc, "gpu": gpu, "seconds": time.time() - t0, "log": log[-6000:],
            "tar": buf.getvalue(), "kernels": _sh(f"tail -3 {WORK}/kernels.log")[1], "hf": hf_log}


@app.function(cpu=8, memory=32768, timeout=3600, volumes={"/models": models})
def fetch(repos: list) -> str:
    """Download Hugging Face repos to the models volume (/models/hf/<org>__<name>) on a CPU machine."""
    procs = [(r, subprocess.Popen(f"{WORK}/.venv/bin/hf download {r} --local-dir /models/hf/{r.replace('/', '__')} 2>&1 | tail -2",
                                  shell=True, stdout=subprocess.PIPE, text=True)) for r in repos]
    out = ""
    for r, p in procs:
        out += f"{r}: {p.communicate()[0].strip()[-200:]}\n"
    out += _sh("du -sh /models/hf/* 2>/dev/null")[1]
    models.commit()
    return out


@app.function(gpu=GPU, cpu=8, memory=65536, timeout=1500)
def stage_a() -> dict:
    """The streaming ceiling of this GPU, and the same ops through torch."""
    t0 = time.time()
    rc, log = _sh(f"bash /kit/build_mk.sh {WORK}; cd {WORK}/megakernel && (./mk_gemv shapes_4b_step.txt; "
                  f"{WORK}/.venv/bin/python torch_baseline.py shapes_4b_step.txt) 2>&1", timeout=1400)
    gpu = _sh("nvidia-smi --query-gpu=name,memory.total,compute_cap --format=csv,noheader")[1].strip()
    return {"name": "stage_a", "rc": rc, "gpu": gpu, "seconds": time.time() - t0, "log": log, "tar": b""}


@app.local_entrypoint()
def fetch_models(repos: str):
    print(fetch.remote(repos.split(",")))


@app.local_entrypoint()
def main():
    out = Path(os.environ.get("KIT_OUT", "out"))
    (out / "runs").mkdir(parents=True, exist_ok=True)
    plan = dict(PLAN)
    if os.environ.get("KIT_PLAN"):
        plan = {k: tuple(v) for k, v in json.loads(Path(os.environ["KIT_PLAN"]).read_text()).items()}
    only = set(filter(None, os.environ.get("KIT_ONLY", "").split(",")))
    if only:
        plan = {k: v for k, v in plan.items() if k in only}
    turns = int(os.environ.get("TURNS", "40"))
    t0 = time.time()
    total = 0.0
    with ThreadPoolExecutor(max_workers=32) as pool:
        futs = {}
        if not only or "stage_a" in only:
            futs[pool.submit(stage_a.remote)] = "stage_a"
        for name, (tree, env, cargs) in plan.items():
            futs[pool.submit(job.remote, name, tree, env, cargs, turns)] = name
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
            if name == "stage_a":
                (out / "stage_a.log").write_text(r["log"]); (out / "gpu.txt").write_text(r["gpu"] + "\n")
            lines = [l for l in r["log"].splitlines() if l.startswith(("TTFT", "decode", "server ready", "server died"))]
            print(f"[{time.time() - t0:6.0f}s] {name}: rc={r['rc']} gpu_s={r['seconds']:.0f} {r['gpu']} | "
                  + " | ".join(lines)[:300], flush=True)
    print(f"GPU seconds used by this plan: {total:.0f} ({total / 3600:.2f} GPU-hours)")
