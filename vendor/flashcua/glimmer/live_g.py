"""Muse Glimmer 1.5 for the live server (live/serve.sh with LIVE_MODEL=glimmer), in modal_v1's terms: modal_g.py's image (glimmer/vllm.patch and our
kernels) and the settings of its fastest run."""
import subprocess
from pathlib import Path

import modal_g as g

V, CUDA, GPU = g.V, g.CUDA, "B300"
PY = f"{V}/bin/python"
image = g.image
B300 = dict(gpu=GPU, cpu=16, memory=196608, volumes={"/models": g.models}, max_containers=1)
CACHE = Path("/models/g_cache.tar.gz")                       # kernels compiled at run time, from the benchmark runs
ARGS = [*g.BASE, *g.DF(15), "--compilation-config", g.J({"compile_mm_encoder": True})]
ARGS[ARGS.index("--gpu-memory-utilization") + 1] = "0.6"    # (room for the speech model on the same GPU)
ENV = {"VLLM_GLIMMER_GLK": "1", "VLLM_GLIMMER_GLN": "1", "VLLM_GLIMMER_GLA": "2", "VLLM_GLIMMER_TOPK": "1", "VLLM_GLIMMER_GFA": "1", "VLLM_GLIMMER_GLD": "1",
       # frames: only changed rows sent to the engine, encoder started before the request's bookkeeping, a new frame encoded before its request
       "VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1", "VLLM_RT_PREENCODE": "1"}
RUN = {"HF_HUB_OFFLINE": "1", "VLLM_ENGINE_READY_TIMEOUT_S": "1500"}


def setup() -> None:
    """Apply the Glimmer overlay to the installed vLLM."""
    subprocess.run(f"[ -d /patch/vllm ] && cp -r /patch/vllm/. {g.SITE}/vllm/", shell=True, check=True)


def serving_dir() -> str:
    return g.M
