#!/usr/bin/env bash
# Live speech to text on one Modal B300 (X2Streaming-ASR-4B in our engine). Text is final the moment it appears.
#
#   asr/serve.sh                  start the server; prints its URL; Ctrl-C stops it and the GPU
#   asr/serve.sh say <file|->     speak an audio file (or raw 16 kHz mono int16 from stdin) to it in real time
#   asr/serve.sh stop             stop a server left running
#
# HOURS=1 (default): it stops by itself after this long.   WRITE_AT=0.03 (default): how sure it must be to write; higher is slower and a little more accurate.
set -euo pipefail
HERE="$PWD"; cd "$(dirname "${BASH_SOURCE[0]}")/.."; R="$PWD"; source tools/env.sh; export HOURS="${HOURS:-1}"
case "${1:-serve}" in
  serve) exec "$MODAL" run asr/modal_live.py ;;
  say)   shift; cd "$HERE"; exec "$PY" "$R/asr/say.py" "$@" ;;
  stop)  ids="$("$MODAL" app list --json | "$PY" -c "import json,sys; print(*[a['app_id'] for a in json.load(sys.stdin) if a['description']=='rt-asr-live' and a['state']!='stopped'])")"
         for i in $ids; do "$MODAL" app stop -y "$i"; done; rm -f asr/.endpoint; echo "stopped: ${ids:-nothing was running}" ;;
  *)     sed -n '2,8p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
