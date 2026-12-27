#!/usr/bin/env bash
# Stage A on the allocated L40S: streaming ceiling of the GEMV core, and the torch baseline for the same ops.
set -uo pipefail
B="$(cd "$(dirname "$0")/.." && pwd)"
cd "$B/megakernel"
echo "host $(hostname) CVD=${CUDA_VISIBLE_DEVICES:-unset}"; nvidia-smi --query-gpu=name,memory.used,utilization.gpu --format=csv,noheader
./mk_gemv shapes_4b_step.txt
"$B/.venv/bin/python" torch_baseline.py shapes_4b_step.txt
