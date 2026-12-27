"""Qwen4-35B-A3B on a Modal B300: the recorded RIL episodes replayed against one server configuration each.

Q4_ONLY=a,b modal run q4/modal_q4.py     results in q4/out/<name>/
Applies the pinned Python overlay from live/vllm.patch.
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
    image = image.add_local_dir(str(ROOT / "ril/workload"), "/ril/workload")
    for f in ("ril_replay.py", "passthrough.jinja", "frame_codec.py"):
        image = image.add_local_file(str(ROOT / "ril" / f), f"/ril/{f}")
    image = image.add_local_file(str(HERE / "probe.py"), "/ril/probe.py")
    image = image.add_local_file(str(HERE / "res_sweep.py"), "/ril/res_sweep.py")
    image = image.add_local_dir(str(HERE / "kern"), "/kern", ignore=["__pycache__", "old", "bench", "*.log"])
    import sys
    sys.path.insert(0, str(ROOT.resolve()))
    from tools.prepare import overlay
    if COMMIT != (ROOT / "live/VLLM_BASE").read_text().strip():
        raise ValueError("vLLM wheel and patch revisions disagree")
    image = image.add_local_dir(str(overlay("live") / "vllm"), "/patch/vllm")
app = modal.App("rt-q4", image=image)
models = modal.Volume.from_name("rt-vllm-models")

M = "/models/hf/RedHatAI__Qwen4-35B-A3B-NVFP4"
RX = "/models/hf/RadixArk__Qwen4-35B-A3B-NVFP4"
DF = "/models/hf/incoai__Qwen4-35B-A3B-DFlash2"
TOK = "/models/ril/q38_27b_ril_nothink_s260_nvfp4"    # the 27B's fast tokenizer and processor: the same ids, and it renders our template
J = lambda o: json.dumps(o, separators=(",", ":"))
SIZES = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 768, 1024, 1280, 1536, 1792, 1920, *range(2048, 2561, 64), 2816, 3072, 3328, 3584, 3840, 4096]
COMMON = ["--trust-remote-code", "--limit-mm-per-prompt", J({"image": 64}), "--max-model-len", "65536", "--kv-cache-dtype", "nvfp4",
          "--attention-config.indexer_kv_dtype", "fp8", "--tokenizer-mode", "hf", "--chat-template", "/ril/passthrough.jinja", "--chat-template-content-format", "openai"]
OURS = ["--max-num-seqs", "4", "--max-num-batched-tokens", "4096", "--encoder-cache-size", "49152", "--prefix-match-unit", "64",
        "--compilation-config", J({"cudagraph_mm_encoder": True, "encoder_cudagraph_token_budgets": [2040], "encoder_cudagraph_max_vision_items_per_batch": 1,
                                   "max_prefill_cudagraph_capture_tokens": 4096, "prefill_cudagraph_capture_token_sizes": [s for s in SIZES if s >= 16]})]
MTP = lambda n: ["--speculative-config", J({"method": "mtp", "num_speculative_tokens": n, "index_share_for_mtp_iteration": True})]
MTPQ = lambda n, q="nvfp4": ["--speculative-config", J({"method": "mtp", "num_speculative_tokens": n, "index_share_for_mtp_iteration": True, "draft_lm_head_quantization": q})]
DFL = lambda d=DF: ["--speculative-config", J({"method": "dflash", "num_speculative_tokens": 7, "model": d})]
CLIENT = ["--image-ref", "uuid-ref", "--prewarm", "all", "--max-tokens", "160"]
# v0's frame path on this model: only changed tiles sent, changed rows to the GPU, encoder started before the request's bookkeeping
FRAME = {"VLLM_RT_TENSOR_DELTA": "gpu", "VLLM_RT_EARLY_ENCODE": "1", "VLLM_RT_PREENCODE": "1", "VLLM_RT_FUSED_VIT": "1"}
DELTA = ["--image-ref", "uuid-ref", "--prewarm", "all", "--max-tokens", "160", "--frame-format", "delta"]
ONE = [a if OURS[k - 1] != "--max-num-seqs" else "1" for k, a in enumerate(OURS)]
FI = ["--mm-encoder-attn-backend", "FLASHINFER"]
GPUTABLE = ["--engram-config", J({"cpu_offload": False})]
BEST = [*ONE, *MTPQ(5), *GPUTABLE, *FI]
DVN = lambda n: ["--speculative-config", J({"method": "mtp", "num_speculative_tokens": n, "index_share_for_mtp_iteration": True, "draft_lm_head_quantization": "nvfp4", "use_local_argmax_reduction": True})]
# drafts from the first 98,304 tokens and the special ones
DV = ["--speculative-config", J({"method": "mtp", "num_speculative_tokens": 5, "index_share_for_mtp_iteration": True, "draft_lm_head_quantization": "nvfp4", "use_local_argmax_reduction": True})]
RXF = {**FRAME, "MODEL": RX}
KV = lambda t: [a if a != "nvfp4" else t for a in COMMON]
MONO = {**RXF, "VLLM_Q4_MONO": "1"}
# every screenshot size of res_sweep.py with its own encoder graph, and prefill graphs just above each
IMG = [220, 510, 880, 1400, 2040, 3600, 5600, 8160]
WIDE = ["--max-num-seqs", "1", "--max-num-batched-tokens", "8704", "--encoder-cache-size", "49152", "--prefix-match-unit", "64",
        "--compilation-config", J({"cudagraph_mm_encoder": True, "encoder_cudagraph_token_budgets": IMG, "encoder_cudagraph_max_vision_items_per_batch": 1, "max_prefill_cudagraph_capture_tokens": 8704,
                                   "prefill_cudagraph_capture_token_sizes": sorted({16, 32, 64, 128, 256, 512, 1024, 8704} | {x for i in IMG for x in range((i + 31) // 32 * 32, i + 225, 32)})})]
# name -> (server arguments, environment, client arguments, kernel trace of the first steps)
PLAN = {
    "recipe": ([*COMMON, *MTP(3)], {}, CLIENT, False),
    "flags_mtp3": ([*COMMON, *OURS, *MTP(3)], {}, CLIENT, True),
    "flags_plain": ([*COMMON, *OURS], {}, CLIENT, True),
    # is greedy output stable? the same server again; without any cache reuse; with a bf16 KV cache; the checkpoint with bf16 dense layers
    "plain_again": ([*COMMON, *OURS], {}, [*CLIENT, "--score-steps", "4"], False),
    "plain_nocache": ([*COMMON, *[a for k, a in enumerate(OURS) if a != "--prefix-match-unit" and OURS[k - 1] != "--prefix-match-unit"], "--no-enable-prefix-caching"], {},
                      [*[a for a in CLIENT if a not in ("--prewarm", "all")], "--score-steps", "4"], False),
    "plain_bf16kv": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS, {}, [*CLIENT, "--score-steps", "4"], False),
    "radix_plain": ([*COMMON, *OURS], {"MODEL": RX}, [*CLIENT, "--score-steps", "4"], True),
    "probe_rh": ([*COMMON, *OURS], {}, ["probe"], False),
    "probe_rh_bf16kv": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS, {}, ["probe"], False),
    "probe_radix": ([*COMMON, *OURS], {"MODEL": RX}, ["probe"], False),
    "probe_radix_bf16kv": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS, {"MODEL": RX}, ["probe"], False),
    # which switch makes repeated prompts agree? (bf16 dense layers, bf16 KV cache)
    "ab_base": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS, {"MODEL": RX}, ["probe"], False),
    "ab_invariant": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS, {"MODEL": RX, "VLLM_BATCH_INVARIANT": "1"}, ["probe"], False),
    "ab_nograph": ([a if a != "nvfp4" else "auto" for a in COMMON] + [a for a in OURS if not a.startswith("{") and a != "--compilation-config"] + ["--compilation-config", J({"cudagraph_mode": "NONE"})], {"MODEL": RX}, ["probe"], False),
    "ab_gdntriton": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS + ["--gdn-prefill-backend", "triton"], {"MODEL": RX}, ["probe"], False),
    "ab_gputable": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS + ["--engram-config", J({"cpu_offload": False})], {"MODEL": RX}, ["probe"], False),
    "ab_nounit": ([a if a != "nvfp4" else "auto" for a in COMMON] + [a for k, a in enumerate(OURS) if a != "--prefix-match-unit" and OURS[k - 1] != "--prefix-match-unit"], {"MODEL": RX}, ["probe"], False),
    "ab_onepass": ([a if a != "nvfp4" else "auto" for a in COMMON] + [a if a != "4096" else "32768" for a in OURS], {"MODEL": RX}, ["probe"], False),
    "ab_gdndecode": ([a if a != "nvfp4" else "auto" for a in COMMON] + OURS, {"MODEL": RX, "VLLM_GDN_DECODE_KERNEL": "triton"}, ["probe"], False),
    # cheap switches; every chain starts with its own control ("c1_", "c2_": one machine each)
    "c1_mtp3": ([*COMMON, *OURS, *MTP(3)], {}, CLIENT, False),
    "c1_mtp3_dh": ([*COMMON, *OURS, *MTPQ(3)], {}, CLIENT, True),
    "c1_mtp5_dh": ([*COMMON, *OURS, *MTPQ(5)], {}, CLIENT, False),
    "c1_mtp7_dh": ([*COMMON, *OURS, *MTPQ(7)], {}, CLIENT, False),
    "c2_mtp3": ([*COMMON, *OURS, *MTP(3)], {}, CLIENT, False),
    "c2_radix_mtp3": ([*COMMON, *OURS, *MTP(3)], {"MODEL": RX}, CLIENT, False),
    "c2_encfi": ([*COMMON, *OURS, *MTPQ(3), "--mm-encoder-attn-backend", "FLASHINFER", "--engram-config", J({"cpu_offload": False})], {}, CLIENT, True),
    "c2_radix_mtp5_dh": ([*COMMON, *OURS, *MTPQ(5)], {"MODEL": RX}, CLIENT, False),
    "f_mtp3": ([*COMMON, *OURS, *MTP(3)], {}, CLIENT, False),
    "f_delta": ([*COMMON, *OURS, *MTP(3)], FRAME, DELTA, False),
    "f_delta_fi": ([*COMMON, *OURS, *MTP(3), *GPUTABLE, "--mm-encoder-attn-backend", "FLASHINFER"], {**FRAME, "VLLM_RT_PROFILE_DIR": "/tmp/run/f_delta_fi"}, DELTA, True),
    # the winners together, on the checkpoint with bf16 dense layers; one sequence only
    "g_mtp5": ([*COMMON, *ONE, *MTPQ(5), *GPUTABLE, *FI], {**FRAME, "MODEL": RX}, DELTA, False),
    "g_mtp4": ([*COMMON, *ONE, *MTPQ(4), *GPUTABLE, *FI], {**FRAME, "MODEL": RX}, DELTA, False),
    "g_mtp5_prof": ([*COMMON, *ONE, *MTPQ(5), *GPUTABLE, *FI], {**FRAME, "MODEL": RX, "VLLM_RT_PROFILE_DIR": "/tmp/run/g_mtp5_prof"}, DELTA, True),
    "g_mtp7": ([*COMMON, *ONE, *MTPQ(7), *GPUTABLE, *FI], {**FRAME, "MODEL": RX}, DELTA, False),
    # KV cache formats and expert backends, around the best setup so far (g_mtp5)
    "h_base": ([*COMMON, *BEST], RXF, DELTA, False),
    "h_fp8kv": ([*KV("fp8"), *BEST], RXF, DELTA, True),
    "h_bf16kv": ([*KV("auto"), *BEST], RXF, DELTA, False),
    "h_moe_cute": ([*COMMON, *BEST, "--moe-backend", "flashinfer_cutedsl"], RXF, DELTA, True),
    "h_moe_mega": ([*COMMON, *BEST, "--moe-backend", "deep_gemm_mega_moe"], RXF, DELTA, True),
    # expert backends with the fp8 KV cache
    "j_base": ([*KV("fp8"), *BEST], RXF, DELTA, False),
    "j_cute": ([*KV("fp8"), *BEST, "--moe-backend", "flashinfer_cutedsl"], RXF, DELTA, True),
    "j_mega": ([*KV("fp8"), *BEST, "--moe-backend", "deep_gemm_mega_moe", "--enable-expert-parallel"], RXF, DELTA, True),
    # the best setup on fresh servers, and plain decoding twice: how much do identical runs differ?
    **{f"best_{i}": ([*KV("fp8"), *BEST], RXF, DELTA, False) for i in range(1, 4)},
    **{f"nospec_{i}": ([*KV("fp8"), *ONE, *GPUTABLE, *FI], RXF, DELTA, False) for i in range(1, 3)},
    # the verify step as a megakernel, against the same server without it
    "m_base": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], RXF, DELTA, False),
    "m_mono": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**MONO, "VLLM_Q4_MONO_STATS": "1", "Q4K_FLAGS": "-DQ4K_TRACE"}, DELTA, False),
    "m_fast": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": ""}, DELTA, False),
    "cpu_prof": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_PROFILE_DIR": "/tmp/run/cpu_prof", "VLLM_RT_CPROFILE": "1"}, DELTA, False),
    "m_ev": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_RT_PROFILE_DIR": "/tmp/run/m_ev"}, DELTA, False),
    "n_ev2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_PROFILE_DIR": "/tmp/run/n_ev2"}, DELTA, False),
    # a throwaway server first (the first one of a container is slower), then new and stock in turn
    "w_first": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], RXF, DELTA, False),
    "w_new1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304"}, DELTA, False),
    "w_base1": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], RXF, DELTA, False),
    "w_new2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304"}, DELTA, False),
    "w_base2": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], RXF, DELTA, False),
    "g_check": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "check"}, DELTA, False),
    "g_new": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "g_ctl": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "0"}, DELTA, False),
    "g_ev": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/g_ev"}, DELTA, False),
    "s_new": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_SKIP_EMBEDS": "1"}, DELTA, False),
    "s_ctl": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_SKIP_EMBEDS": "0"}, DELTA, False),
    "s_nev": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_SKIP_EMBEDS": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/s_nev"}, DELTA, False),
    "s_cev": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_SKIP_EMBEDS": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/s_cev"}, DELTA, False),
    "t_check": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_STEADY_METADATA": "check"}, DELTA, False),
    "t_new": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_STEADY_METADATA": "1"}, DELTA, False),
    "t_ctl": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_STEADY_METADATA": "0"}, DELTA, False),
    "t_nev": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_STEADY_METADATA": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/t_nev"}, DELTA, False),
    "t_cev": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_STEADY_METADATA": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/t_cev"}, DELTA, False),
    "u_new1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "u_ctl1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "0"}, DELTA, False),
    "u_new2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "u_ctl2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "0"}, DELTA, False),
    "v5a": ([*KV("fp8"), *ONE, *DVN(5), *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_T": "6", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "v6": ([*KV("fp8"), *ONE, *DVN(6), *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_T": "7", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "v7": ([*KV("fp8"), *ONE, *DVN(7), *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_T": "8", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "v5b": ([*KV("fp8"), *ONE, *DVN(5), *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_T": "6", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "p_f0": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "0"}, ["probe"], False),
    "p_f8": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "1"}, ["probe"], False),
    "f_new1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "1"}, DELTA, False),
    "f_ctl1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "0"}, DELTA, False),
    "f_new2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "1"}, DELTA, False),
    "f_ctl2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "0"}, DELTA, False),
    "f_ev0": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_ev0"}, DELTA, False),
    "f_ev1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_ev1"}, DELTA, False),
    "f_ev2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_ev2"}, DELTA, False),
    "f_ev3": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_ev3"}, DELTA, False),
    "pre_prof": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/pre_prof", "VLLM_RT_CPROFILE": "1"}, DELTA, False),
    "q_check": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_QSA_PLAN": "check", "VLLM_RT_PROFILE_DIR": "/tmp/run/q_check"}, DELTA, False),
    "q_new1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_QSA_PLAN": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/q_new1"}, DELTA, False),
    "q_ctl1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_QSA_PLAN": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/q_ctl1"}, DELTA, False),
    "q_new2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_QSA_PLAN": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/q_new2"}, DELTA, False),
    "q_ctl2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_QSA_PLAN": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/q_ctl2"}, DELTA, False),
    "f_tr0": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "0", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_tr0"}, DELTA, True),
    "f_tr1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_Q4_FP8_DENSE": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/f_tr1"}, DELTA, True),
    "e_p0": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, ["probe"], False),
    "e_p8": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6", "--mm-encoder-attn-dtype", "fp8"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, ["probe"], False),
    "e_new1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6", "--mm-encoder-attn-dtype", "fp8"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/e_new1"}, DELTA, False),
    "e_ctl1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/e_ctl1"}, DELTA, False),
    "e_new2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6", "--mm-encoder-attn-dtype", "fp8"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/e_new2"}, DELTA, False),
    "e_ctl2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/e_ctl2"}, DELTA, False),
    "z_new1": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "z_base1": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**RXF, "VLLM_Q4_QSA_PLAN": "0", "VLLM_RT_STEADY_METADATA": "0", "VLLM_RT_SKIP_EMBEDS": "0"}, DELTA, False),
    "z_new2": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "z_base2": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**RXF, "VLLM_Q4_QSA_PLAN": "0", "VLLM_RT_STEADY_METADATA": "0", "VLLM_RT_SKIP_EMBEDS": "0"}, DELTA, False),
    "z_new3": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1"}, DELTA, False),
    "z_base3": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**RXF, "VLLM_Q4_QSA_PLAN": "0", "VLLM_RT_STEADY_METADATA": "0", "VLLM_RT_SKIP_EMBEDS": "0"}, DELTA, False),
    "res1": ([*KV("fp8"), *WIDE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/res1"}, ["sweep"], False),
    "res2": ([*KV("fp8"), *WIDE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_GREEDY_VERIFY": "1", "VLLM_RT_PROFILE_DIR": "/tmp/run/res2"}, ["sweep"], False),
    "n_ev": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_PROFILE_DIR": "/tmp/run/n_ev"}, DELTA, False),
    "n_dv": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304"}, DELTA, False),
    "n_dv_prof": ([*KV("fp8"), *ONE, *DV, *GPUTABLE, *FI, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_DRAFT_VOCAB": "98304", "VLLM_RT_PROFILE_DIR": "/tmp/run/n_dv_prof"}, DELTA, True),
    "m_check": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**MONO, "VLLM_Q4_MONO_CHECK": "1", "Q4K_FLAGS": "", "Q4K_CHECK": " | -DQ4K_NS=8"}, DELTA, False),
    "m_mono_prof": ([*KV("fp8"), *BEST, "--gpu-memory-utilization", "0.6"], {**MONO, "Q4K_FLAGS": "", "VLLM_RT_PROFILE_DIR": "/tmp/run/m_mono_prof"}, DELTA, True),
    "radix_mtp3": ([*COMMON, *OURS, *MTP(3)], {"MODEL": RX}, CLIENT, True),
}


def serving_dir(model: str) -> str:
    """The checkpoint with the tokenizer and processor files of the 27B. Qwen4's own tokenizer ignores chat templates: it wraps the rendered
    prompt into another chat turn and opens a <think> block."""
    d = Path("/tmp/model") / Path(model).name
    if not d.exists():
        d.mkdir(parents=True)
        text = lambda f: f.name.startswith(("tokeniz", "tiktoken", "encoding_", "processing_", "processor_", "preprocessor_", "video_preprocessor", "chat_template",
                                            "vocab.", "merges.", "special_tokens", "added_tokens"))
        for src, want in ((model, False), (TOK, True)):
            for f in Path(src).iterdir():
                if text(f) == want:
                    (d / f.name).symlink_to(f)
    return str(d)


@app.function(gpu="B300", cpu=16, memory=196608, timeout=2400, volumes={"/models": models})
def job(name: str, args: list, env: dict, client: list, trace: bool) -> dict:
    t0, run, sock = time.time(), f"/tmp/run/{name}", "/tmp/vllm.sock"
    os.makedirs(run)
    # kernels compiled at run time, kept between runs
    cache = Path("/models/q4_cache.tar.gz")
    if cache.exists():
        subprocess.run(f"mkdir -p /root/.cache && tar -xzf {cache} -C /root/.cache", shell=True)
    n0 = sum(len(f) for _, _, f in os.walk("/root/.cache"))
    subprocess.run(f"[ -d /patch/vllm ] && cp -r /patch/vllm/. {SITE}/vllm/", shell=True)
    if trace:
        args = [*args, "--profiler-config", J({"profiler": "torch", "torch_profiler_dir": "/tmp/trace", "torch_profiler_with_stack": False})]
        env = {**env, "VLLM_SERVER_DEV_MODE": "1"}
    e = {**os.environ, "HF_HUB_OFFLINE": "1", "PATH": f"{V}/bin:{CUDA}/bin:" + os.environ["PATH"], "CUDA_HOME": CUDA, "LIBRARY_PATH": f"{CUDA}/lib", "VLLM_ENGINE_READY_TIMEOUT_S": "1500", **env}
    if env.get("VLLM_Q4_MONO") == "1":  # the megakernel, compiled for this run's number of tokens
        e.update(Q4K_DIR="/kern", Q4K_LIB="/tmp/libq4k.so")
        cc = subprocess.run(["nvcc", "-O3", "-std=c++20", "--shared", "-Xcompiler", "-fPIC", "-gencode", "arch=compute_103a,code=sm_103a", "-cudart", "shared", "-I/kern",
                             f"-DQ4K_TS=C({env.get('Q4K_T', '6')})", *env.get("Q4K_FLAGS", "").split(), "/kern/mk.cu", "-o", "/tmp/libq4k.so"], env=e, capture_output=True, text=True)
        if cc.returncode:
            return {"rc": 1, "log": "kernel: " + (cc.stdout + cc.stderr)[-3000:], "gpu_s": time.time() - t0, "gpu": "", "tar": b""}
    if env.get("Q4K_CHECK"):  # more builds of the kernel for the check: "flags | src=mk_v12.cu flags | ..."
        jobs = []
        for n, v in enumerate(x.strip() for x in env["Q4K_CHECK"].split("|")):
            fl = v.split(); src = next((x[4:] for x in fl if x.startswith("src=")), "mk.cu"); fl = [x for x in fl if not x.startswith("src=")]
            jobs.append((v, f"/tmp/libq4k_{n}.so", subprocess.Popen(["nvcc", "-w", "-O3", "-std=c++20", "--shared", "-Xcompiler", "-fPIC", "-gencode", "arch=compute_103a,code=sm_103a", "-cudart", "shared", "-I/kern",
                         "-DQ4K_TS=C(6)", *fl, f"/kern/{src}", "-o", f"/tmp/libq4k_{n}.so"], env=e)))
        e["Q4K_LIBS"] = "|".join(f"{lib}={v}" for v, lib, p in jobs if p.wait() == 0)
    log = open(f"{run}/server.log", "w")
    cpu = next((l.split(":")[1].strip() for l in open("/proc/cpuinfo") if l.startswith("model name")), "?"); mhz = [float(l.split(":")[1]) for l in open("/proc/cpuinfo") if l.startswith("cpu MHz")]
    log.write(f"HOST cpu: {cpu}, {os.cpu_count()} threads, {max(mhz or [0]):.0f} MHz\n"); log.flush()
    p = subprocess.Popen([f"{V}/bin/vllm", "serve", serving_dir(env.get("MODEL", M)), "--uds", sock, *args], env=e, stdout=log, stderr=subprocess.STDOUT)
    curl = lambda *a, t=2: subprocess.run(["curl", "-sf", "-m", str(t), "--unix-socket", sock, *a], capture_output=True, text=True)
    out, rc = "", 1
    while curl("http://localhost/health").returncode:
        if p.poll() is not None or time.time() - t0 > 1500:
            out = "server did not start"
            break
        time.sleep(2)
    else:
        ready = time.time() - t0
        rep = [f"{V}/bin/python", "/ril/res_sweep.py" if client == ["sweep"] else "/ril/probe.py", "--uds", sock] if client in (["probe"], ["sweep"]) else [f"{V}/bin/python", "/ril/ril_replay.py", "--uds", sock, "--workload", "/ril/workload", *client]
        c = subprocess.run([*rep, "--out", run, "--label", name], capture_output=True, text=True, timeout=900)
        rc, out = c.returncode, f"ready after {ready:.0f} s\n" + (c.stdout + c.stderr)[-6000:]
        if trace and rc == 0:
            curl("-X", "POST", "http://localhost/start_profile", t=60)
            subprocess.run([*rep, "--out", "/tmp/traced", "--episodes", "1", "--turns", "12", "--warmup", "0"], capture_output=True, text=True, timeout=600)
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
    out += f"\ncompiled files kept: {n0} -> {n1}"
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        tar.add(run, arcname=name)
    gpu = subprocess.run("nvidia-smi --query-gpu=name --format=csv,noheader", shell=True, capture_output=True, text=True).stdout.strip()
    return {"rc": rc, "log": out, "gpu_s": time.time() - t0, "gpu": gpu, "tar": buf.getvalue()}


@app.function(gpu="B300", cpu=16, memory=196608, timeout=3600, volumes={"/models": models})
def chain(jobs: list) -> list:
    """Several servers one after the other on one GPU (the checkpoint is read from the volume once)."""
    out = []
    for j in jobs:
        try:
            out.append(job.local(*j))
        except Exception as ex:  # noqa: BLE001
            out.append({"rc": 1, "log": f"failed: {ex!r}"[:2000], "gpu_s": 0, "gpu": "", "tar": b""})
        subprocess.run("pkill -9 -f '[v]llm serve|[E]ngineCore' ; sleep 4; rm -rf /tmp/vllm.sock /tmp/trace /tmp/traced", shell=True)
        print(j[0], "rc", out[-1]["rc"], flush=True)
    return out


@app.local_entrypoint()
def main():
    only = [x for x in os.environ.get("Q4_ONLY", "").split(",") if x]
    (HERE / "out").mkdir(exist_ok=True)
    t0 = time.time()

    def keep(n, r):
        (HERE / "out" / f"{n}.log").write_text(r["log"])
        if r["tar"]:
            with tarfile.open(fileobj=io.BytesIO(r["tar"]), mode="r:gz") as tar:
                tar.extractall(HERE / "out", filter="data")
        print(f"[{time.time() - t0:5.0f}s] {n}: rc={r['rc']} gpu_s={r['gpu_s']:.0f} {r['gpu']} | {r['log'].splitlines()[0] if r['log'] else ''}", flush=True)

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
