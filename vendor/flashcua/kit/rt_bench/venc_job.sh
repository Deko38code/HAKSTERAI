#!/usr/bin/env bash
# Run the vision-tower benchmark inside the current Slurm allocation.
#   venc_job.sh <out_name> [venc_bench args]
set -uo pipefail
BASE="${RT_BASE:-$(cd "$(dirname "$0")/../.." && pwd)}"
NAME="$1"; shift
mkdir -p "$BASE/runs/venc"
export PYTHONPATH="$BASE/vllm" HF_HUB_OFFLINE=1
echo "host $(hostname) CUDA_VISIBLE_DEVICES=${CUDA_VISIBLE_DEVICES:-unset}"
nvidia-smi --query-gpu=index,name,memory.used,utilization.gpu --format=csv,noheader
exec "$BASE/.venv/bin/python" "$BASE/vllm/rt_bench/venc_bench.py" --out "$BASE/runs/venc/$NAME.json" "$@"
