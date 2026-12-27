#!/usr/bin/env bash
# Compile the shared libraries used in the Live images. No GPU or weights needed.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-${UFV_BUILD_DIR:-$root/.build}/cuda}"
mkdir -p "$out"
nvcc="${NVCC:-nvcc}"
if [[ -n "${CUDA_HOME:-}" ]]; then
    nvcc="${NVCC:-$CUDA_HOME/bin/nvcc}"
    export LIBRARY_PATH="$CUDA_HOME/lib:$CUDA_HOME/lib64:${LIBRARY_PATH:-}"
fi
"$nvcc" --version
common=(-O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a -cudart shared)
q4="$root/q4/kern"
"$nvcc" "${common[@]}" -gencode arch=compute_100a,code=sm_100a -I"$q4" \
    '-DQ4K_TS=C(6)' "$q4/mk.cu" -o "$out/libq4k.so"
echo "built $out/libq4k.so"
glimmer="$root/glimmer/kern"
for name in glk gla gln gfa gld; do
    "$nvcc" "${common[@]}" -cudadevrt none -I"$glimmer" \
        "$glimmer/$name.cu" -o "$out/lib$name.so"
    echo "built $out/lib$name.so"
done
