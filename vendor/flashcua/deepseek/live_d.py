"""DeepSeek-V4.1-Flash-1214 for Live.

The default TP=4 setup uses latency-specialized decode and the DSpark draft
heads. DS_TP=2 selects the standard decode backend. Both use v1's image.
"""
import json
import os
import subprocess
from pathlib import Path

import modal

import modal_v1 as v

V, CUDA, PY, GPU = v.V, v.CUDA, v.PY, "B300"
M = "/models/hf/deepseek-ai__DeepSeek-V4.1-Flash-1214"
if modal.is_local():
    TP = int(os.environ.get("DS_TP", "4"))
else:
    visible = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=index", "--format=csv,noheader"], text=True
    )
    TP = len(visible.splitlines())
if TP not in (2, 4):
    raise ValueError(f"DeepSeek requires two or four visible GPUs, got {TP}")
image = v.image
B300 = dict(gpu=f"B300:{TP}", cpu=32, memory=471040, volumes={"/models": v.models}, max_containers=1)     # (460 GiB of host memory: the engram tables, pinned)
CACHE = Path("/models/deepseek_cache.tar.gz")                # kernels compiled at run time (vLLM's compile cache, FlashInfer, Triton)
J = lambda o: json.dumps(o, separators=(",", ":"))
SPEC = {"method": "dspark", "draft_sample_method": "probabilistic"}


def engine_args(tp):
    if tp not in (2, 4):
        raise ValueError(f"DeepSeek requires two or four GPUs, got {tp}")
    args = [
        "--tensor-parallel-size", str(tp), "--max-model-len", "131072",
        "--limit-mm-per-prompt", J({"image": 1024}), "--max-num-seqs", "1",
        "--max-num-batched-tokens", "4096", "--speculative-config", J(SPEC),
        "--gpu-memory-utilization", "0.92",
    ]
    if tp == 4:
        args += [
            "--attention-config", J({"backend": "FLASHINFER_MLA_SPARSE_DSV41",
                                     "indexer_kv_dtype": "mxfp4", "indexer_sparse_logits": True}),
            "--kv-cache-dtype", "fp8",
            "--compilation-config", J({
                "cudagraph_mode": "FULL_AND_PIECEWISE", "cudagraph_mm_encoder": True,
                "encoder_cudagraph_token_budgets": [192, 578, 882],
                "encoder_cudagraph_max_vision_items_per_batch": 1,
            }),
            "--mm-encoder-attn-backend", "FLASH_ATTN",
            "--additional-config", J({"decode_backend": "latency_specialized"}),
        ]
    return args


ARGS = engine_args(TP)
ENV = {"VLLM_RT_PREENCODE": "1", "VLLM_RT_TENSOR_DELTA": "1"}
RUN = {"HF_HUB_OFFLINE": "1", "VLLM_ENGINE_READY_TIMEOUT_S": "2400", "PYTHONPATH": "/v1"}


def serving_dir() -> str:
    return M
