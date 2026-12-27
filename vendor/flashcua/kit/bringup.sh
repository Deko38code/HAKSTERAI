#!/usr/bin/env bash
# One-time setup of the real-time vLLM kit on a fresh GPU machine (x86_64 or
# aarch64, any NVIDIA GPU from sm_80). Idempotent: rerun after a failure.
#
#   ./bringup.sh            # set up under ./work
#   ./run_all.sh            # then run every benchmark
#
# Env: KIT_WORK (default ./work), MODEL_DIR (an existing Qwen3.5-4B folder, to
# skip the download), KIT_MODEL (default Qwen/Qwen3.5-4B).
set -euo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)"
WORK="${KIT_WORK:-$KIT/work}"
mkdir -p "$WORK"; cd "$WORK"
log() { echo "[bringup $(date +%T)] $*"; }

ARCH="$(uname -m)"
log "host $(hostname), $ARCH"
# KIT_NO_GPU=1: set up without a GPU (an image build); the kernel benchmark is then built by run_all.sh
if [ -z "${KIT_NO_GPU:-}" ]; then
  nvidia-smi --query-gpu=index,name,memory.total,compute_cap --format=csv,noheader || { log "no GPU visible"; exit 1; }
fi

# ---- python environment
if ! command -v uv >/dev/null 2>&1; then
  log "installing uv"
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi
if [ ! -x .venv/bin/python ]; then
  log "creating venv"
  uv venv --python 3.12 .venv
fi
PY="$WORK/.venv/bin/python"
if ! "$PY" -c "import vllm, torch" >/dev/null 2>&1; then
  WHL="$(ls "$KIT"/wheels/vllm-*"$ARCH".whl | head -1)"
  log "installing $(basename "$WHL")"
  export UV_LINK_MODE=copy UV_HTTP_TIMEOUT=600
  # the exact versions of the environment the results were measured in (x86_64); without them on a miss
  if [ -n "${KIT_NO_GPU:-}" ]; then
    # without a GPU to look at (an image build), "auto" would pick the CPU build of torch: name the CUDA 13
    # index, and let the pinned versions (torch==2.14.0+cu130, ...) select from it
    IDX="--extra-index-url https://download.pytorch.org/whl/cu130 --index-strategy unsafe-best-match"
    # shellcheck disable=SC2086
    uv pip install --python "$PY" "$WHL" $IDX -c "$KIT/constraints.txt" \
      || uv pip install --python "$PY" "$WHL" "torch==2.14.0+cu130" $IDX
  else
    uv pip install --python "$PY" "$WHL" --torch-backend=auto -c "$KIT/constraints.txt" \
      || uv pip install --python "$PY" "$WHL" --torch-backend=auto
  fi
  uv pip install --python "$PY" orjson pillow huggingface_hub
fi
"$PY" -c "import torch; print('torch', torch.__version__, 'cuda', torch.version.cuda); assert torch.version.cuda, 'CPU-only torch was installed'"
# FlashInfer's precompiled kernels: without them Blackwell compiles kernels at server start (best effort)
if [ ! -f .kernels_done ]; then
  log "FlashInfer kernels"
  timeout 900 "$WORK/.venv/bin/vllm" download-kernels > kernels.log 2>&1 && touch .kernels_done || log "download-kernels failed (see kernels.log); continuing"
fi

# ---- source trees: ours (rt-main) and the stock reference (profiler only), with the wheel's compiled parts
SITE="$("$PY" -c "import vllm, os; print(os.path.dirname(vllm.__file__))")"
for t in vllm:rt-main wt-base:base; do
  d="${t%%:*}"; a="${t##*:}"
  stamp="$(md5sum "$KIT/src/$a.tar.gz" | cut -d' ' -f1)"
  if [ "$(cat "$d/.kit_stamp" 2>/dev/null)" != "$stamp" ]; then
    log "unpacking $a"
    rm -rf "$d"
    tar -xzf "$KIT/src/$a.tar.gz"
    cp -rn "$SITE/." "$d/vllm/"   # extensions, kernels and generated files the source tree does not carry
    echo "$stamp" > "$d/.kit_stamp"
  fi
done
rm -rf wt-base/rt_bench && cp -r vllm/rt_bench wt-base/rt_bench   # the reference runs with the same bench tools

# ---- model
if [ -n "${MODEL_DIR:-}" ]; then
  ln -sfn "$MODEL_DIR" model
elif [ ! -f model/config.json ]; then
  log "downloading ${KIT_MODEL:-Qwen/Qwen3.5-4B}"
  "$WORK/.venv/bin/hf" download "${KIT_MODEL:-Qwen/Qwen3.5-4B}" --local-dir model \
    || "$PY" -c "from huggingface_hub import snapshot_download as d; d('${KIT_MODEL:-Qwen/Qwen3.5-4B}', local_dir='model')"
fi
test -f model/config.json || { log "model missing"; exit 1; }

# ---- recorded trajectory
if [ ! -d episode ]; then
  mkdir -p episode && tar -xf "$KIT/data/episode.tar" -C episode --strip-components=1
fi

# ---- the 4-bit checkpoint (best effort): ModelOpt NVFP4 weights, bf16 LM head, MTP head and vision tower kept
if [ ! -f model_fp4/config.json ] && [ "${KIT_MODEL_FP4:-AxionML/Qwen3.5-4B-NVFP4}" != "none" ]; then
  log "downloading ${KIT_MODEL_FP4:-AxionML/Qwen3.5-4B-NVFP4}"
  "$WORK/.venv/bin/hf" download "${KIT_MODEL_FP4:-AxionML/Qwen3.5-4B-NVFP4}" --local-dir model_fp4 \
    || "$PY" -c "from huggingface_hub import snapshot_download as d; d('${KIT_MODEL_FP4:-AxionML/Qwen3.5-4B-NVFP4}', local_dir='model_fp4')" \
    || log "4-bit checkpoint not downloaded; continuing"
fi

# ---- the streaming-core benchmark, built for this GPU
if [ -z "${KIT_NO_GPU:-}" ]; then "$KIT/build_mk.sh" "$WORK" || true; fi
log "ready: $WORK"
