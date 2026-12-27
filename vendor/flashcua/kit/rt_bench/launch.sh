#!/usr/bin/env bash
# Launch a profile run detached on the GPU node (a dropped SSH session cannot
# kill it), then wait for it by polling its log on the shared disk.
#   rt_bench/launch.sh <run_name> "<ENV=val ...>" [client args...]
# e.g. rt_bench/launch.sh prefill2_x "GPU=0 PORT=8020 RT_PRESET=cua1080 CLIENT=cua_replay.py MAXLEN=65536" --turns 40
set -uo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${RT_BASE:-$(cd "$(dirname "$0")/../.." && pwd)}"
NAME="$1"; ENVS="$2"; shift 2
LOG="$BASE/runs/$NAME.launch.log"; mkdir -p "$BASE/runs"; : > "$LOG"
ssh -o BatchMode=yes "${NODE:-babel-p5-28}" "cd $SRC && nohup setsid bash -c 'export $ENVS; rt_bench/run_profile.sh $NAME $*; echo RUN-EXIT \$?' > $LOG 2>&1 < /dev/null &"
for _ in $(seq 1 900); do
  grep -q "RUN-EXIT" "$LOG" && break
  "$BASE/.venv/bin/python" -c "import time; time.sleep(2)"
done
tail -5 "$LOG" | cut -c1-200
