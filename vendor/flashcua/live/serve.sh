#!/usr/bin/env bash
# The live server on one Modal B300 close to the app (LIVE_MODEL=inkling: Inkling 2 Small on two B300s; =deepseek: DeepSeek-V4.1-Flash-1214 on four B300s by default, DS_TP=2 for two; =glimmer: Muse Glimmer 1.5).
#   live/serve.sh                    start it, optionally probing from MAC=<ut name>
#                                    HOURS=3 by default, IDLE=20 minutes without a client
#   live/serve.sh push [options]     session code, prompts and settings (JSON) for the next session, without a restart
#   live/serve.sh log | stop
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; L="$ROOT/live"; export LIVE_RUN="${LIVE_RUN:-$L/.run}"; mkdir -p "$L/.run" "$LIVE_RUN"     # LIVE_RUN=<dir>: a second server beside the first (its run id, endpoint, sessions)
source "$ROOT/tools/env.sh"

ctl() { "$PY" - "$@" <<'PYEOF'
import sys, json, time, modal
from pathlib import Path
import os
L = Path(sys.argv[1]); box = modal.Dict.from_name("rt-live-box"); r = (Path(os.environ["LIVE_RUN"]) / "run_id").read_text().strip(); c = box.get(f"{r}/ctl") or {}
if sys.argv[2] == "push":
    sys.path.insert(0, str(L))
    from runtime_files import reload_files, source
    # The push may run in a different shell from the launch.
    compact = (box.get(f"{r}/options") or {}).get("compact", False)
    files = {n: source(L, n).read_text() for n in reload_files(compact)}
    c.update(version=time.time(), options=json.loads(sys.argv[3]) if len(sys.argv) > 3 else c.get("options", {}), files=files)
if sys.argv[2] == "stop": c["stop"] = True
if sys.argv[2] == "log": c["log"] = time.time()
box[f"{r}/ctl"] = c; print(sys.argv[2], "ok")
PYEOF
}
case "${1:-serve}" in
  serve)
    case "${LIVE_MODEL:-qwen4}" in
      qwen4|glimmer|inkling) ;;
      deepseek) [[ "${DS_TP:-4}" =~ ^(2|4)$ ]] || { echo "DS_TP must be 2 or 4" >&2; exit 2; } ;;
      *) echo "LIVE_MODEL must be qwen4, inkling, deepseek, or glimmer" >&2; exit 2 ;;
    esac
    "$L/net/build.sh" -q
    if [[ ! -s "$L/.run/key" ]]; then
      "$PY" -c 'import secrets; print(secrets.token_hex(12))' > "$L/.run/key"
    fi
    chmod 600 "$L/.run/key"
    LIVE_KEY=$(<"$L/.run/key")
    [[ -n "$LIVE_KEY" ]] || { echo "Empty Live key" >&2; exit 1; }
    export LIVE_KEY
    export RUN_ID="r$(date +%m%d%H%M%S)-$$"; echo "$RUN_ID" > "$LIVE_RUN/run_id"; rm -f "$LIVE_RUN/endpoint"
    # --detach: a lost heartbeat of this machine must not stop the server (seen twice on 2026-12-17). It stops by itself: IDLE, HOURS
    exec "$MODAL" run --detach "$L/modal_live.py::serve" --hours "${HOURS:-3}" --idle "${IDLE:-20}" --n "${N:-$(case "${LIVE_MODEL:-}" in inkling|deepseek) echo 2 ;; *) echo 4 ;; esac)}" ;;
  push) ctl "$L" push ${2:+"$2"} ;;
  log|stop) ctl "$L" "$1" ;;
  prepare)
    "$L/net/build.sh" -q
    case "${LIVE_MODEL:-}" in
      glimmer|deepseek) "$PY" "$ROOT/tools/prepare.py" "$LIVE_MODEL" ;;
      *) "$PY" "$ROOT/tools/prepare.py" live ;;
    esac ;;
  *) echo "Usage: live/serve.sh [serve | prepare | push [json] | log | stop]" >&2; exit 2 ;;
esac
