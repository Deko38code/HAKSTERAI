#!/usr/bin/env bash
# v1 serving: Qwen4-35B-A3B in NVFP4 on one Modal B300, with our decode megakernel, at the pinned version.
#
#   v1/serve.sh            start the server; prints its URL and key location; Ctrl-C stops it and the GPU
#   v1/serve.sh prepare    stage the pinned source without starting a server
#   v1/serve.sh bench      measure it again (120 recorded steps) and compare with v1/baseline.json
#   v1/serve.sh ask        send one recorded step to the running server
#   v1/serve.sh stop       stop a v1 server left running
#
# HOURS=2 (default): the server stops by itself after this long.
# The code is the git tag v1-serving of this repository and its pinned vLLM overlay.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; TAG="${V1_TAG:-v1-serving}"
source "$ROOT/tools/env.sh"

# the pinned sources, unpacked once per pair of commits
A="$(git -C "$ROOT" rev-parse --short "$TAG^{commit}")"
if [[ "$TAG" = v1-serving ]]; then
  OVERLAY="$("$PY" "$ROOT/tools/prepare.py" v1)"
  B="${OVERLAY##*/}"
else
  # Existing custom paired tags still use the caller's primary vLLM repository.
  B="$(git -C "$ROOT/vllm" rev-parse --short "$TAG^{commit}")"
fi
SRC="${UFV_BUILD_DIR:-$ROOT/v1/.build}/v1-$A-$B"
if [[ ! -f "$SRC/.ok" ]]; then
  rm -rf "$SRC"; mkdir -p "$SRC/vllm_patch"
  git -C "$ROOT" archive "$TAG" v1 ril q4/kern | tar -x -C "$SRC"
  if [[ "$TAG" = v1-serving ]]; then
    cp -R "$OVERLAY/vllm" "$SRC/vllm_patch/"
  else
    BASE="$(cat "$SRC/v1/VLLM_BASE")"
    git -C "$ROOT/vllm" diff --name-only --diff-filter=d "$BASE" "$TAG" -- vllm > "$SRC/changed"
    git -C "$ROOT/vllm" archive "$TAG" $(cat "$SRC/changed") | tar -x -C "$SRC/vllm_patch"
  fi
  touch "$SRC/.ok"
fi
export V1_SRC="$SRC" V1_ROOT="$ROOT" HOURS="${HOURS:-2}"

case "${1:-serve}" in
  prepare) echo "$SRC" ;;
  serve) exec "$MODAL" run "$SRC/v1/modal_v1.py::serve" ;;
  bench) exec "$MODAL" run "$SRC/v1/modal_v1.py::bench" ;;
  ask)   exec "$PY" "$SRC/v1/ask.py" "$ROOT" ;;
  stop)  ids="$("$MODAL" app list --json | "$PY" -c "import json,sys; print(*[a['app_id'] for a in json.load(sys.stdin) if a['description']=='rt-v1' and a['state']!='stopped'])")"
         for i in $ids; do "$MODAL" app stop -y "$i"; done; rm -f "$ROOT/v1/.endpoint"; echo "stopped: ${ids:-nothing was running}" ;;
  *)     sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
