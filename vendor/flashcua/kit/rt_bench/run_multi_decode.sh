#!/usr/bin/env bash
# One server, several client runs against it (saves the ~6 min server start).
#   rt_bench/run_multi.sh <server_name> "<suffix>|<loop_client args>" ...
# Writes runs/<server_name>_<suffix>/ for each. Env as run_profile.sh.
set -uo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${RT_BASE:-$(cd "$(dirname "$0")/../.." && pwd)}"
NAME="$1"; shift
SRV="$BASE/runs/${NAME}_server"; PORT="${PORT:-8011}"; PY="$BASE/.venv/bin/python"
mkdir -p "$SRV"; rm -f "$SRV"/events.*.jsonl
# shellcheck disable=SC2086
PORT="$PORT" "$SRC/rt_bench/serve.sh" "$SRV" ${SERVE_ARGS:-} > "$SRV/server.log" 2>&1 &
SERVER=$!
trap 'kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null' EXIT
for i in $(seq 1 400); do
  curl -sf -m 2 "http://127.0.0.1:$PORT/health" >/dev/null && break
  kill -0 $SERVER 2>/dev/null || { echo "server died"; grep -E "Error|error" "$SRV/server.log" | tail -15; tail -5 "$SRV/server.log"; exit 1; }
  "$PY" -c "import time; time.sleep(2)"
done
echo "server ready on $(hostname) after ~$((i*2))s"
LABEL="$(hostname -s) $(nvidia-smi --query-gpu=name --format=csv,noheader -i "${GPU:-0}")"
for spec in "$@"; do
  suffix="${spec%%|*}"; cargs="${spec#*|}"
  RUN="$BASE/runs/${NAME}_${suffix}"; mkdir -p "$RUN"; rm -f "$RUN"/events.*.jsonl "$RUN/client.json"
  echo "== ${NAME}_${suffix}: $cargs"
  # shellcheck disable=SC2086
  "$PY" "$SRC/rt_bench/loop_client.py" --port "$PORT" --out "$RUN" --label "$LABEL ${SERVE_ARGS:-}" $cargs | tail -3 || continue
  "$PY" -c "import time; time.sleep(1)"
  cp "$SRV"/events.*.jsonl "$RUN"/
  "$PY" "$SRC/rt_bench/build_dashboard.py" "$RUN" | grep -v "^wrote"
done
"$PY" "$SRC/rt_bench/publish.py" >/dev/null
