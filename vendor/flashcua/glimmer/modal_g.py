"""Muse Glimmer 1.5 (30B dense, NVFP4) on a Modal B300: one server configuration per run, measured with bench.py.

G_ONLY=a,b+c modal run glimmer/modal_g.py      results in glimmer/out/<name>/ ("b+c": one machine, one after the other)
Applies the pinned Python overlay from glimmer/vllm.patch.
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
ROOT = HERE.parent
COMMIT = "ba1a4f28d5e46f10b253fa0ab5e3c7db346d90e5"
WHEEL = f"https://wheels.vllm.ai/{COMMIT}/vllm-0.36.0rc1.dev40%2Bg{COMMIT[:9]}-cp311-abi3-manylinux_2_28_x86_64.whl"
V = "/opt/venv"
SITE = f"{V}/lib/python3.12/site-packages"
CUDA = f"{SITE}/nvidia/cu13"
GPU = os.environ.get("G_GPU", "B300")

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates", "libnuma1")
    .pip_install("uv")
    .run_commands(f"uv venv --python 3.12 {V}",
                  f"UV_HTTP_TIMEOUT=900 uv pip install --python {V}/bin/python '{WHEEL}' --extra-index-url https://download.pytorch.org/whl/cu130 --index-strategy unsafe-best-match",
                  f"uv pip install --python {V}/bin/python tiktoken orjson pillow numpy ninja pip 'nvidia-cuda-nvcc>=13.0,<13.1' 'nvidia-cuda-crt>=13.0,<13.1' 'nvidia-nvvm>=13.0,<13.1'",
                  f"ln -sf libcudart.so.13 {CUDA}/lib/libcudart.so",
                  f"{V}/bin/python -c \"import torch; print('torch', torch.__version__, torch.version.cuda); assert torch.version.cuda\"")
    .run_commands(f"for i in 1 2 3 4; do FLASHINFER_DISABLE_VERSION_CHECK=1 timeout 600 {V}/bin/python -m flashinfer download-kernels && touch /opt/kernels.ok && break; done; test -f /opt/kernels.ok")
)
if modal.is_local():
    # the layer kernel (VLLM_GLIMMER_GLK=1): glk.py and libglk.so
    for f in ("dev.cuh", "glk.cu", "glk.py", "gla.cu", "gln.cu", "gln.py", "gfa.cu", "gld.cu", "gld.py"):
        image = image.add_local_file(str(HERE / "kern" / f), f"/kern/{f}", copy=True)
    image = image.run_commands(f"mkdir -p /opt/glk && {CUDA}/bin/nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a "
                               f"-cudart shared -cudadevrt none -L{CUDA}/lib -I/kern /kern/glk.cu -o /opt/glk/libglk.so && "
                               f"{CUDA}/bin/nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a "
                               f"-cudart shared -cudadevrt none -L{CUDA}/lib /kern/gla.cu -o /opt/glk/libgla.so && "
                               f"{CUDA}/bin/nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a "
                               f"-cudart shared -cudadevrt none -L{CUDA}/lib -I/kern /kern/gln.cu -o /opt/glk/libgln.so && "
                               f"{CUDA}/bin/nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a "
                               f"-cudart shared -cudadevrt none -L{CUDA}/lib -I/kern /kern/gfa.cu -o /opt/glk/libgfa.so && "
                               f"{CUDA}/bin/nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a "
                               f"-cudart shared -cudadevrt none -L{CUDA}/lib -I/kern /kern/gld.cu -o /opt/glk/libgld.so")
    image = image.run_commands(f"uv pip install --python {V}/bin/python --only-binary :all: --no-deps av==19.1.0",
                               f"{V}/bin/python -c \"import av; av.CodecContext.create('hevc', 'r')\"")
    image = image.add_local_dir(str(ROOT / "ril/workload"), "/ril/workload").add_local_file(str(HERE / "bench.py"), "/g/bench.py").add_local_file(str(HERE / "test_qk.py"), "/g/test_qk.py").add_local_file(str(HERE / "check_ckpt.py"), "/g/check_ckpt.py").add_local_file(str(HERE / "gemm_bench.py"), "/g/gemm_bench.py").add_local_file(str(HERE / "da_info.py"), "/g/da_info.py")
    import sys
    sys.path.insert(0, str(ROOT.resolve()))
    from tools.prepare import overlay
    if COMMIT != (ROOT / "glimmer/VLLM_BASE").read_text().strip():
        raise ValueError("vLLM wheel and patch revisions disagree")
    image = image.add_local_dir(str(overlay("glimmer") / "vllm"), "/patch/vllm")
app = modal.App("rt-glimmer", image=image)
models = modal.Volume.from_name("rt-vllm-models")

M = "/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4"
DA = "/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4-assistant"
J = lambda o: json.dumps(o, separators=(",", ":"))
BASE = ["--max-model-len", "65536", "--max-num-seqs", "1", "--limit-mm-per-prompt", J({"image": 64}), "--kv-cache-dtype", "auto",
        "--gpu-memory-utilization", "0.85"]
DF = lambda n=15, **o: ["--speculative-config", J({"method": "dflash", "model": DA, "num_speculative_tokens": n, **o})]
CLIENT = ["--episodes", "3", "--turns", "12", "--max-tokens", "256", "--effort", "low", "--long", "4", "--long-tokens", "1024"]
# name -> (server arguments, environment, client arguments, torch trace of a few requests)
PLAN = {
    "a_plain": (BASE, {}, CLIENT, False),
    "a_df15": ([*BASE, *DF(15)], {}, CLIENT, False),
    "a_df7": ([*BASE, *DF(7)], {}, CLIENT, False),
    "a_df15_tr": ([*BASE, *DF(15)], {}, CLIENT, True),
    # other linear kernels for the 16-token verify step (W4A16 attention projections, W4A4 MLP)
    **{f"b_{b}": ([*BASE, *DF(15), "--linear-backend", b], {}, CLIENT, False)
       for b in ("marlin", "b12x", "humming", "flashinfer_trtllm", "flashinfer_cudnn", "cutlass", "flashinfer_b12x")},
    # QK-norm + RoPE as one in-place kernel (VLLM_GLIMMER_FUSED_QK, on by default) against the unfused code
    "c_fq": ([*BASE, *DF(15)], {}, CLIENT, False),
    "c_ref": ([*BASE, *DF(15)], {"VLLM_GLIMMER_FUSED_QK": "0"}, CLIENT, False),
    "c_fq_tr": ([*BASE, *DF(15)], {}, CLIENT, True),
    "c_fq2": ([*BASE, *DF(15)], {}, CLIENT, False),
    "d_qkvg": ([*BASE, *DF(15)], {}, CLIENT, False),
    "d_qkvg_tr": ([*BASE, *DF(15)], {}, CLIENT, True),
    # the verify step as our layer kernel's launches (glimmer/kern/glk.cu)
    "e_glk": ([*BASE, *DF(15)], {"VLLM_GLIMMER_GLK": "1"}, CLIENT, False),
    "e_ref": ([*BASE, *DF(15)], {}, CLIENT, False),
    "e_glk_tr": ([*BASE, *DF(15)], {"VLLM_GLIMMER_GLK": "1"}, CLIENT, True),
    # + the vision encoder's blocks compiled
    "f_vc": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1"}, CLIENT, False),
    "f_vc_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1"}, CLIENT, True),
    "h_gla": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLA": "1"}, CLIENT, False),
    # W4A16 GEMMs of up to 16 rows (the drafter's) by glimmer/kern/gln.cu
    "i_gln": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1"}, CLIENT, False),
    "i_gln_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1"}, CLIENT, True),
    "j_rnd": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1"}, CLIENT, False),
    "j_rnd_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1"}, CLIENT, True),
    "j_att": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2"}, CLIENT, False),
    "j_prof": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_PROF": "1"}, CLIENT, False),
    "j_gfa": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1", "VLLM_GLIMMER_GFA": "1"}, CLIENT, False),
    "j_gld": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1", "VLLM_GLIMMER_GFA": "1", "VLLM_GLIMMER_GLD": "1"}, CLIENT, False),
    "j_gld_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1", "VLLM_GLIMMER_GFA": "1", "VLLM_GLIMMER_GLD": "1"}, CLIENT, True),
    "j_gfa_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1", "VLLM_GLIMMER_GFA": "1"}, CLIENT, True),
    "j_gfa_chk": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1", "VLLM_GLIMMER_GFA": "1", "VLLM_GLIMMER_GLA_CHECK": "1"}, CLIENT, False),
    "j_topk": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1"}, CLIENT, False),
    "j_topk_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1"}, CLIENT, True),
    "j_att_chk": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_GLA_CHECK": "1"}, CLIENT, False),
    "j_att_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2"}, CLIENT, True),
    "h_gla_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLA": "1"}, CLIENT, True),
    "g_notrt_tr": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True}), "--attention-config", J({"use_trtllm_attention": False})],
                   {"VLLM_GLIMMER_GLK": "1"}, CLIENT, True),
    "f_vc_rt": ([*BASE, *DF(15), "--compilation-config", J({"compile_mm_encoder": True})], {"VLLM_GLIMMER_GLK": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_vc_rt/rt"},
                CLIENT, False),
}


@app.function(gpu=GPU, cpu=16, memory=196608, timeout=3000, volumes={"/models": models})
def job(name: str, args: list, env: dict, client: list, trace: bool) -> dict:
    t0, run, sock = time.time(), f"/tmp/run/{name}", "/tmp/vllm.sock"
    os.makedirs(run)
    cache = Path("/models/g_cache.tar.gz")      # kernels compiled at run time, kept between runs
    if cache.exists():
        subprocess.run(f"mkdir -p /root/.cache && tar -xzf {cache} -C /root/.cache", shell=True)
    n0 = sum(len(f) for _, _, f in os.walk("/root/.cache"))
    subprocess.run(f"[ -d /patch/vllm ] && cp -r /patch/vllm/. {SITE}/vllm/", shell=True)
    if trace:
        args = [*args, "--profiler-config", J({"profiler": "torch", "torch_profiler_dir": "/tmp/trace", "torch_profiler_with_stack": False})]
        env = {**env, "VLLM_SERVER_DEV_MODE": "1"}
    e = {**os.environ, "HF_HUB_OFFLINE": "1", "PATH": f"{V}/bin:{CUDA}/bin:" + os.environ["PATH"], "CUDA_HOME": CUDA, "LIBRARY_PATH": f"{CUDA}/lib",
         "VLLM_ENGINE_READY_TIMEOUT_S": "1500", **env}
    log = open(f"{run}/server.log", "w")
    p = subprocess.Popen([f"{V}/bin/vllm", "serve", env.get("MODEL", M), "--uds", sock, *args], env=e, stdout=log, stderr=subprocess.STDOUT)
    curl = lambda *a, t=2: subprocess.run(["curl", "-sf", "-m", str(t), "--unix-socket", sock, *a], capture_output=True, text=True)
    out, rc = "", 1
    while curl("http://localhost/health").returncode:
        if p.poll() is not None or time.time() - t0 > 1500:
            out = "server did not start\n" + open(f"{run}/server.log").read()[-5000:]
            break
        time.sleep(2)
    else:
        ready = time.time() - t0
        rep = [f"{V}/bin/python", "/g/bench.py", "--uds", sock]
        c = subprocess.run([*rep, *client, "--out", run, "--label", name], capture_output=True, text=True, timeout=1500)
        rc, out = c.returncode, f"ready after {ready:.0f} s\n" + (c.stdout + c.stderr)[-8000:]
        if trace and rc == 0:
            curl("-X", "POST", "http://localhost/start_profile", t=60)
            subprocess.run([*rep, "--out", "/tmp/traced", "--episodes", "1", "--turns", "3", "--long", "1", "--long-tokens", "256"], capture_output=True, text=True, timeout=600)
            curl("-X", "POST", "http://localhost/stop_profile", t=900)
            subprocess.run(f"cp $(ls -S /tmp/trace/*rank*0*.gz /tmp/trace/*.gz 2>/dev/null | head -1) {run}/trace.json.gz", shell=True)
    p.terminate()
    try:
        p.wait(20)
    except subprocess.TimeoutExpired:
        p.kill()
    n1 = sum(len(f) for _, _, f in os.walk("/root/.cache"))
    if n1 > n0:
        subprocess.run(f"tar -czf /tmp/c.tgz -C /root/.cache --exclude=huggingface . && cp /tmp/c.tgz {cache}.{name} && mv {cache}.{name} {cache}", shell=True)
        models.commit()
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        tar.add(run, arcname=name)
    gpu = subprocess.run("nvidia-smi --query-gpu=name --format=csv,noheader", shell=True, capture_output=True, text=True).stdout.strip()
    return {"rc": rc, "log": out, "gpu_s": time.time() - t0, "gpu": gpu, "tar": buf.getvalue()}


@app.function(gpu=GPU, cpu=16, memory=65536, timeout=1200)
def script(path: str) -> str:
    subprocess.run(f"[ -d /patch/vllm ] && cp -r /patch/vllm/. {SITE}/vllm/", shell=True)
    c = subprocess.run([f"{V}/bin/python", path], capture_output=True, text=True, timeout=1100)
    return c.stdout + c.stderr[-4000:]


@app.function(cpu=8, memory=32768, timeout=1200, volumes={"/models": models})
def cpu_script(path: str) -> str:
    c = subprocess.run([f"{V}/bin/python", path], capture_output=True, text=True, timeout=1100)
    return c.stdout + c.stderr[-4000:]


@app.function(gpu=GPU, cpu=16, memory=196608, timeout=6000, volumes={"/models": models})
def chain(jobs: list) -> list:
    out = []
    for j in jobs:
        try:
            out.append(job.local(*j))
        except Exception as ex:  # noqa: BLE001
            out.append({"rc": 1, "log": f"failed: {ex!r}"[:2000], "gpu_s": 0, "gpu": "", "tar": b""})
        subprocess.run("pkill -9 -f '[v]llm serve|[E]ngineCore' ; sleep 4; rm -rf /tmp/vllm.sock /tmp/trace /tmp/traced", shell=True)
    return out


@app.local_entrypoint()
def main():
    if os.environ.get("G_SCRIPT"):
        print((cpu_script if os.environ.get("G_CPU") else script).remote(os.environ["G_SCRIPT"]))
        return
    only = [x for x in os.environ.get("G_ONLY", "").split(",") if x]
    (HERE / "out").mkdir(exist_ok=True)
    t0 = time.time()

    def keep(n, r):
        (HERE / "out" / f"{n}.log").write_text(r["log"])
        if r["tar"]:
            with tarfile.open(fileobj=io.BytesIO(r["tar"]), mode="r:gz") as tar:
                tar.extractall(HERE / "out", filter="data")
        summ = next((l for l in r["log"].splitlines() if l.startswith("SUMMARY")), r["log"].splitlines()[0] if r["log"] else "")
        print(f"[{time.time() - t0:5.0f}s] {n}: rc={r['rc']} gpu_s={r['gpu_s']:.0f} {r['gpu']} | {summ}", flush=True)

    def go(group):
        names = group.split("+")
        if len(names) == 1:
            keep(group, job.remote(group, *PLAN[group]))
        else:
            for n, r in zip(names, chain.remote([(n, *PLAN[n]) for n in names])):
                keep(n, r)

    with ThreadPoolExecutor(8) as pool:
        futs = {pool.submit(go, g): g for g in only}
        for f in as_completed(futs):
            if f.exception() is not None:
                print(f"[{time.time() - t0:5.0f}s] {futs[f]}: FAILED {f.exception()!r}"[:500], flush=True)
