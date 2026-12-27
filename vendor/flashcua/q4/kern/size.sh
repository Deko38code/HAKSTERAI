#!/usr/bin/env bash
# Report code bytes for T=6, optionally without individual prologues (-a).
set -euo pipefail
cd "$(dirname "$0")"
nv="${NVCC:-${CUDA_HOME:-../../.venv/lib/python3.12/site-packages/nvidia/cu13}/bin/nvcc}"
[[ -x "$nv" ]] || nv=nvcc
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
one() {
    "$nv" -O3 -std=c++20 -cubin '-DQ4K_TS=C(6)' -gencode arch=compute_103a,code=sm_103a -I. "$1" -o "$out/$2.cubin"
    local hex
    hex=$(readelf -S -W "$out/$2.cubin" | awk '/ \.text\./ {print $(NF-5)}' | tail -1)
    [[ "$hex" =~ ^[[:xdigit:]]+$ ]] || { echo "No CUDA text section" >&2; return 1; }
    printf '%d\n' "0x$hex"
}
all=$(one mk.cu all)
echo "all $all"
if [[ "${1:-}" == -a ]]; then
    for k in HCD HCU INP GDN OUT RTR SH2 TOP EX1 EX2; do
        sed "s/^          case $k: p\..*$/          case $k: break;/" mk.cu > "$out/v_$k.cu"
        n=$(one "$out/v_$k.cu" "$k")
        echo "$k prologue $((all - n))"
    done
    sed 's/^      epilogue<T>(a, sm, c, warp, lane, launch, acc);$//' mk.cu > "$out/v_epi.cu"
    n=$(one "$out/v_epi.cu" epi)
    echo "epilogue $((all - n))"
fi
