#!/usr/bin/env bash
# One full profile on this machine: start server, run the frame loop, build
# the dashboard, stop the server.
#   rt_bench/run_profile.sh <run_name> [loop_client args...]
# Env: SERVE_ARGS (extra `vllm serve` args), MODEL, PORT, GPU, MAXLEN,
#      CLIENT (loop_client.py or cua_replay.py)
set -uo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${RT_BASE:-$(cd "$(dirname "$0")/../.." && pwd)}"
NAME="$1"; shift
RUN="$BASE/runs/$NAME"; PORT="${PORT:-8011}"; PY="$BASE/.venv/bin/python"
if curl -sf -m 2 "http://127.0.0.1:$PORT/health" >/dev/null; then
  echo "port $PORT already has a server on $(hostname); refusing to profile against it"; exit 1
fi
mkdir -p "$RUN"; rm -f "$RUN"/events.*.jsonl "$RUN/client.json"
# shellcheck disable=SC2086
PORT="$PORT" "$SRC/rt_bench/serve.sh" "$RUN" ${SERVE_ARGS:-} > "$RUN/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT
for i in $(seq 1 400); do
  curl -sf -m 2 "http://127.0.0.1:$PORT/health" >/dev/null && break
  kill -0 $SERVER 2>/dev/null || { echo "server died"; tail -30 "$RUN/server.log"; exit 1; }
  "$PY" -c "import time; time.sleep(2)"
done
echo "server ready on $(hostname) after ~$((i*2))s"
"$PY" "$SRC/rt_bench/${CLIENT:-loop_client.py}" --port "$PORT" --out "$RUN" \
  --label "$(hostname -s) $(nvidia-smi --query-gpu=name --format=csv,noheader -i "${GPU:-0}")" "$@" || exit 1
"$PY" "$SRC/rt_bench/build_dashboard.py" "$RUN"
"$PY" "$SRC/rt_bench/publish.py" >/dev/null
