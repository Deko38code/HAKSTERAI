#!/usr/bin/env bash
# Run the live server on this machine, with Qwen4 in a ninfer server that is already running here.
# It needs neither Modal nor vLLM. It never starts, stops or reconfigures ninfer.
set -euo pipefail

# The key, the screenshots and the logs are for this user only.
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIVE="$ROOT/live"
VENV="$ROOT/.venv"
PYTHON="$VENV/bin/python"
KEY_FILE="$LIVE/.run/key"
RUN_DIR="${LIVE_RUN:-$LIVE/.run}"
ENDPOINT_FILE="$RUN_DIR/endpoint"

# For server.py and the Rust link. ninfer.py reads the NINFER_ variables itself.
export LIVE_ENGINE=ninfer
export LIVE_PORT="${LIVE_PORT:-9000}"
export LIVE_BIND="${LIVE_BIND:-127.0.0.1}"
export LIVENET="${CARGO_TARGET_DIR:-$ROOT/.target}/release/liblivenet.so"
ENDPOINT="$LIVE_BIND:$LIVE_PORT"

usage() {
  cat <<'EOF'
Usage: live/local.sh [setup | serve | help]

  setup   Install the Python packages into .venv and build the Rust link. Needed once.
  serve   Serve until Ctrl-C. This is the default.

To give it a task, run this in another shell:
  .venv/bin/python live/cli.py run "Open the settings" --xvfb 1280x736

Environment variables:
  NINFER_URL      the ninfer server. Default: http://127.0.0.1:8000
  NINFER_MODEL    the ID of the model there. Default: qwen4-35b-a3b
  NINFER_API_KEY  the server's API key, if it has one
  LIVE_PORT       the port for clients. Default: 9000
  LIVE_BIND       the address for clients. Default: 127.0.0.1, only this machine
  LIVE_OPTIONS    session options as JSON, for example '{"dump":false}'
  LIVE_RUN        the folder for the endpoint and the logs. Default: live/.run
EOF
}

setup() {
  local requirements="$ROOT/tools/requirements-ninfer.txt"
  if command -v uv >/dev/null; then
    [[ -x "$PYTHON" ]] || uv venv --python 3.12 "$VENV"
    uv pip install --python "$PYTHON" -r "$requirements"
  else
    [[ -x "$PYTHON" ]] || python3.12 -m venv "$VENV"
    "$PYTHON" -m pip install -r "$requirements"
  fi
  "$LIVE/net/build.sh"
}

serve() {
  if [[ ! -x "$PYTHON" || ! -s "$LIVENET" ]]; then
    echo "First run: live/local.sh setup" >&2
    exit 1
  fi
  load_key

  # Each start has its own folder for the options and the session logs.
  local run
  run="$RUN_DIR/local-$(date +%Y%m%d-%H%M%S)-$$"
  mkdir -p "$run"
  if [[ -n "${LIVE_OPTIONS:-}" ]]; then
    echo "$LIVE_OPTIONS" > "$run/options.json"
  fi
  # server.py waits for this file before it connects to the model.
  touch "$run/go"

  "$PYTHON" -u "$LIVE/server.py" "$run" &
  SERVER=$!
  trap stop_server EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  wait_until_ready "$run"
  # Only now does the endpoint belong to this server. Until here it may name another one that runs.
  echo "$ENDPOINT" > "$ENDPOINT_FILE"
  trap 'stop_server; remove_endpoint' EXIT
  echo "Serving on $ENDPOINT. Logs: $run"
  wait "$SERVER"
}

# Clients must know this key. serve.sh uses the same file.
load_key() {
  mkdir -p "$(dirname "$KEY_FILE")"
  if [[ ! -s "$KEY_FILE" ]]; then
    "$PYTHON" -c 'import secrets; print(secrets.token_hex(12))' > "$KEY_FILE"
  fi
  LIVE_KEY="$(<"$KEY_FILE")"
  export LIVE_KEY
}

wait_until_ready() {
  local run="$1"
  while [[ ! -e "$run/ready" ]]; do
    if ! kill -0 "$SERVER" 2>/dev/null; then
      # The server has already said why it ended. Pass its exit code on.
      wait "$SERVER"
      exit
    fi
    sleep .1
  done
}

stop_server() {
  kill "$SERVER" 2>/dev/null || true
  wait "$SERVER" 2>/dev/null || true
}

# Clients find the server through this file. Leave it alone if another server has written it since.
remove_endpoint() {
  if [[ "$(cat "$ENDPOINT_FILE" 2>/dev/null)" == "$ENDPOINT" ]]; then
    rm -f "$ENDPOINT_FILE"
  fi
}

case "${1:-serve}" in
  setup) setup ;;
  serve) serve ;;
  help | -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
