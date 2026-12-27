#!/usr/bin/env bash
# Compile only. The output includes register use and spills.
set -euo pipefail
cd "$(dirname "$0")"
nv="${NVCC:-${CUDA_HOME:-../../.venv/lib/python3.12/site-packages/nvidia/cu13}/bin/nvcc}"
[[ -x "$nv" ]] || nv=nvcc
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
if (( !$# )); then set -- mk.cu; fi
read -ra flags <<< "${FLAGS:-}"
for f in "$@"; do
    "$nv" -O3 -std=c++20 -c "${flags[@]}" -Xptxas -v -gencode arch=compute_103a,code=sm_103a -I. "$f" \
        -o "$out/$(basename "$f").o" 2>&1 | sed -E '/^$|Function properties|Compile time|^ptxas info    : \(C/d' | c++filt | cut -c1-200
done
