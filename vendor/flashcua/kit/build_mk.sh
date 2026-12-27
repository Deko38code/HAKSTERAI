#!/usr/bin/env bash
# Build the streaming-core benchmark for the GPU of this machine. build_mk.sh <work dir>
set -uo pipefail
WORK="$1"; KIT="$(cd "$(dirname "$0")" && pwd)"; PY="$WORK/.venv/bin/python"
CAP="$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader -i "${GPU:-0}" | tr -d '. ')"
NV="$("$PY" -c "import nvidia, os; print(os.path.join(list(nvidia.__path__)[0], 'cu13'))" 2>/dev/null || true)"
NVCC="$(command -v nvcc || true)"; [ -x "$NV/bin/nvcc" ] && NVCC="$NV/bin/nvcc"
mkdir -p "$WORK/megakernel" && cp -f "$KIT"/megakernel/* "$WORK/megakernel/"
[ -n "$NVCC" ] || { echo "no nvcc: skipping mk_gemv"; exit 0; }
INC=""; LIB="-lcudart"
if [ -d "$NV/include" ]; then INC="-I$NV/include"; LIB="-L$NV/lib -Xlinker -rpath,$NV/lib -l:libcudart.so.13"; fi
cd "$WORK/megakernel"
for arch in "sm_$CAP" sm_100 sm_90 sm_89 sm_80; do
  # shellcheck disable=SC2086
  if "$NVCC" -O3 -arch="$arch" -std=c++17 $INC -o mk_gemv mk_gemv.cu $LIB 2> build.log; then
    echo "built mk_gemv for $arch"; exit 0
  fi
done
echo "mk_gemv did not build (see megakernel/build.log)"
