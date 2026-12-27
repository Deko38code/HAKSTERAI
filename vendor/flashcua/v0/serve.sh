#!/usr/bin/env bash
# v0 serving: RIL Qwen3.8-27B (no-think) in NVFP4 on one Modal B300, at the pinned baseline.
#
#   v0/serve.sh            start the server; prints its URL and key location; Ctrl-C stops it and the GPU
#   v0/serve.sh prepare    stage the pinned source without starting a server
#   v0/serve.sh bench      measure the baseline again (120 recorded steps) and compare with v0/baseline.json
#   v0/serve.sh ask        send one recorded step to the running server
#   v0/serve.sh stop       stop a v0 server left running
#
# HOURS=2 (default): the server stops by itself after this long.
# Use the v0-serving tag of this repository and its pinned vLLM overlay.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; TAG="${V0_TAG:-v0-serving}"
source "$ROOT/tools/env.sh"

# the pinned sources, unpacked once per pair of commits
A="$(git -C "$ROOT" rev-parse --short "$TAG^{commit}")"
if [[ "$TAG" = v0-serving ]]; then
  OVERLAY="$("$PY" "$ROOT/tools/prepare.py" v0)"
  B="${OVERLAY##*/}"
else
  # Existing custom paired tags still use the caller's primary vLLM repository.
  B="$(git -C "$ROOT/vllm" rev-parse --short "$TAG^{commit}")"
fi
SRC="${UFV_BUILD_DIR:-$ROOT/v0/.build}/v0-$A-$B"
if [[ ! -f "$SRC/.ok" ]]; then
  rm -rf "$SRC"; mkdir -p "$SRC/vllm_patch"
  git -C "$ROOT" archive "$TAG" v0 ril pear_run/pear/pear | tar -x -C "$SRC"
  if [[ "$TAG" = v0-serving ]]; then
    cp -R "$OVERLAY/vllm" "$SRC/vllm_patch/"
  else
    BASE="$(cat "$SRC/v0/VLLM_BASE")"
    git -C "$ROOT/vllm" diff --name-only --diff-filter=d "$BASE" "$TAG" -- vllm > "$SRC/changed"
    git -C "$ROOT/vllm" archive "$TAG" $(cat "$SRC/changed") | tar -x -C "$SRC/vllm_patch"
  fi
  (cd "$ROOT" && sha256sum --quiet -c "$SRC/v0/KIT.sha256") || { echo "v0 requires the original external kit assets. See README.md." >&2; exit 1; }
  touch "$SRC/.ok"
fi
export V0_SRC="$SRC" V0_ROOT="$ROOT" HOURS="${HOURS:-2}"

case "${1:-serve}" in
  prepare) echo "$SRC" ;;
  serve) exec "$MODAL" run "$SRC/v0/modal_v0.py::serve" ;;
  bench) exec "$MODAL" run "$SRC/v0/modal_v0.py::bench" ;;
  ask)   exec "$PY" "$SRC/v0/ask.py" "$ROOT" ;;
  stop)  ids="$("$MODAL" app list --json | "$PY" -c "import json,sys; print(*[a['app_id'] for a in json.load(sys.stdin) if a['description']=='rt-v0' and a['state']!='stopped'])")"
         for i in $ids; do "$MODAL" app stop -y "$i"; done; rm -f "$ROOT/v0/.endpoint"; echo "stopped: ${ids:-nothing was running}" ;;
  *)     sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
