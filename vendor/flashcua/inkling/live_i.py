"""Inkling 2 Small (thinkingmachines, NVFP4, 594B total / 17B active) for the live server (live/serve.sh with LIVE_MODEL=inkling), in modal_v1's terms:
v1's image (our vLLM, whose base has Inkling 2), two B300s with tensor parallelism, DSpark speculative decoding."""
import json
from pathlib import Path

import modal_v1 as v

V, CUDA, PY, GPU = v.V, v.CUDA, v.PY, "B300"
image = v.image
M = "/models/hf/thinkingmachines__Inkling-2-Small"
B300 = dict(gpu="B300:2", cpu=32, memory=393216, volumes={"/models": v.models}, max_containers=1)
CACHE = Path("/models/inkling_cache.tar.gz")                 # kernels compiled at run time (vLLM's compile cache, FlashInfer, Triton)
J = lambda o: json.dumps(o, separators=(",", ":"))
SPEC = {"method": "dspark", "num_speculative_tokens": 7, "draft_sample_method": "probabilistic"}     # the recipe's
ARGS = ["--tensor-parallel-size", "2", "--max-model-len", "131072", "--limit-mm-per-prompt", J({"image": 64}), "--max-num-seqs", "1",
        "--max-num-batched-tokens", "4096", "--speculative-config", J(SPEC), "--gpu-memory-utilization", "0.93",
        # the vision encoder as CUDA graphs: a 1280x736 screenshot is 608 tokens, a small one of the history (480x280) 84
        "--compilation-config", J({"cudagraph_mm_encoder": True, "encoder_cudagraph_token_budgets": [128, 640], "encoder_cudagraph_max_vision_items_per_batch": 1})]
# (--max-num-batched-tokens: each sliding-window layer keeps its window plus this many tokens per request; 16384 left room for only 29K tokens of context)
ENV = {}
RUN = {"HF_HUB_OFFLINE": "1", "VLLM_ENGINE_READY_TIMEOUT_S": "1800", "PYTHONPATH": "/v1"}


def serving_dir() -> str:
    return M
