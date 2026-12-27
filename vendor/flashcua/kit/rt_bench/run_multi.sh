#!/usr/bin/env bash
# One server, several client variants. Each variant gets its own run dir
# (events are attributed by time window, so sharing the event files is fine).
#   VARIANTS=$'name1|client args\nname2|client args' rt_bench/run_multi.sh <server_run_name>
# Env: SERVE_ARGS, MODEL, PORT, GPU, MAXLEN, RT_PRESET, CLIENT, REPEAT (default 1)
set -uo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${RT_BASE:-$(cd "$(dirname "$0")/../.." && pwd)}"
NAME="$1"; shift
RUN="$BASE/runs/$NAME"; PORT="${PORT:-8011}"; PY="$BASE/.venv/bin/python"
mkdir -p "$RUN"; rm -f "$RUN"/events.*.jsonl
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
LABEL="$(hostname -s) $(nvidia-smi --query-gpu=name --format=csv,noheader -i "${GPU:-0}")"
for rep in $(seq 1 "${REPEAT:-1}"); do
while IFS='|' read -r vname vargs; do
  [ -z "$vname" ] && continue
  [ "${REPEAT:-1}" -gt 1 ] && vname="${vname}_r$rep"
  OUT="$BASE/runs/$vname"; mkdir -p "$OUT"; rm -f "$OUT"/events.*.jsonl "$OUT/client.json"
  echo "=== $vname: $vargs"
  # shellcheck disable=SC2086
  "$PY" "$SRC/rt_bench/${CLIENT:-loop_client.py}" --port "$PORT" --out "$OUT" --label "$LABEL" $vargs | tail -4
  "$PY" -c "import time; time.sleep(1)"
  cp "$RUN"/events.*.jsonl "$OUT"/
  "$PY" "$SRC/rt_bench/build_dashboard.py" "$OUT" | tail -3
done <<< "$VARIANTS"
done
"$PY" "$SRC/rt_bench/publish.py" >/dev/null
