#!/usr/bin/env bash
# Start the instrumented vLLM server with the real-time profiler on.
#   rt_bench/serve.sh <run_dir> [extra vllm serve args...]
# Env: MODEL (default Qwen/Qwen3.5-4B), PORT (8011), GPU (0), MAXLEN (32768),
#      RT_DECODE (speculative draft tokens; 0 = off, 6 recommended), RT_PATH (stock | l40s), MAXSEQS (256)
# The vLLM source used is the checkout this script lives in.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${RT_BASE:-$(cd "$(dirname "$0")/../.." && pwd)}"
export PYTHONPATH="$SRC${PYTHONPATH:+:$PYTHONPATH}"
RUN="$(mkdir -p "$1" && cd "$1" && pwd)"; shift
export VLLM_RT_PROFILE_DIR="$RUN"
export CUDA_VISIBLE_DEVICES="${GPU:-0}"
export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-1}"
# Decode preset (lossless: the target model verifies every drafted token, so
# output is identical to plain decoding). Uses the MTP head that ships in the
# Qwen3.5 checkpoints, with the drafter's copy of the LM head quantized to
# 4-bit. Measured on one L40S, Qwen3.5-4B bf16, single stream:
#   off            77 tok/s
#   RT_DECODE=4   219-247 tok/s  (19-21 ms per step, ~4.7 tokens per step)
#   RT_DECODE=6   264-292 tok/s  (20-23 ms per step)   <- default preset
#   RT_DECODE=8   304-312 tok/s  (23-25 ms per step)
# A step costs the same whether drafts are accepted or not, so a larger value
# is slower than plain decoding once fewer than ~2 tokens per step are
# accepted. RT_DECODE=0 turns it off.
PRESET=()
# RT_DECODE_HEAD: quantization of the drafter's copy of the LM head (nvfp4 by default; "none" keeps it bf16)
RT_DECODE_HEAD_JSON=""
if [ "${RT_DECODE_HEAD:-nvfp4}" != "none" ]; then
  RT_DECODE_HEAD_JSON=",\"draft_lm_head_quantization\":\"${RT_DECODE_HEAD:-nvfp4}\""
fi
if [ "${RT_DECODE:-0}" != "0" ]; then
  PRESET=(--speculative-config
    "{\"method\":\"mtp\",\"num_speculative_tokens\":${RT_DECODE}${RT_DECODE_HEAD_JSON}}")
fi
# RT_PRESET=<name> adds the flags from rt_bench/presets/<name>.env. Lossless
# prefill presets (identical outputs at temperature 0), for 1280x720 frames:
#   cfg3  block-aligned cache hits, one prefill step per turn (recommended)
#   cfg2  64-token cache hits: fewer tokens recomputed, but about a third of
#         turns fall back to three prefill steps
# lossy_small_* presets shrink the frame and change model inputs.
PRESET_ARGS=""
if [ -n "${RT_PRESET:-}" ]; then
  PRESET_ARGS="$(source "$SRC/rt_bench/presets/$RT_PRESET.env"; echo "$SERVE_ARGS")"
fi
# RT_PATH: which kernels serve the model. "stock": whatever vLLM picks for this GPU. "l40s": the paths every
# result was verified on (FlashAttention-2, Triton linear attention, Marlin 4-bit head), forced on any GPU; on
# an L40S the two are the same.
PATH_ARGS=()
if [ "${RT_PATH:-stock}" = "l40s" ]; then
  PATH_ARGS=(--attention-backend FLASH_ATTN --attention-config.flash_attn_version=2
    --gdn-prefill-backend triton --mm-encoder-attn-backend FLASH_ATTN
    --kernel-config '{"linear_backend_per_quant":{"nvfp4_w4a16":"marlin"}}')
fi
# shellcheck disable=SC2086
exec "$BASE/.venv/bin/vllm" serve "${MODEL:-Qwen/Qwen3.5-4B}" \
  --host 127.0.0.1 --port "${PORT:-8011}" \
  --max-model-len "${MAXLEN:-32768}" \
  --limit-mm-per-prompt '{"image": 64}' \
  --max-num-seqs "${MAXSEQS:-256}" \
  "${PATH_ARGS[@]}" \
  "${PRESET[@]}" $PRESET_ARGS "$@"
