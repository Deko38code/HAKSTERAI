#!/usr/bin/env bash
# Compile the standalone experiments. Most are object files, not serving libraries.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${1:-${UFV_BUILD_DIR:-$root/.build}/experiments}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$root"
nvcc="${NVCC:-nvcc}"
if [[ -n "${CUDA_HOME:-}" ]]; then
    nvcc="${NVCC:-$CUDA_HOME/bin/nvcc}"
    export LIBRARY_PATH="$CUDA_HOME/lib:$CUDA_HOME/lib64:${LIBRARY_PATH:-}"
fi

for path in glimmer/kern/*.cu q4/kern/{parked,bench}/*.cu {kit/megakernel,megakernel}/*.cu; do
    target="$out/${path//\//_}"
    case "$path" in
        # The shared libraries have their own build and ABI checks.
        glimmer/kern/gl[aknd].cu|glimmer/kern/gfa.cu) continue ;;
        */mk_gemv.cu) flags=(-arch=sm_89 -std=c++17 -cudart shared) ;;
        */mk_chain.cu) flags=(-arch=sm_89 -std=c++17 -c); target+=.o ;;
        *)
            flags=(-gencode arch=compute_103a,code=sm_103a -std=c++20 -c "-I${path%%/*}/kern")
            target+=.o ;;
    esac
    "$nvcc" -O3 "${flags[@]}" "$path" -o "$target"
    echo "compiled $path"
done
