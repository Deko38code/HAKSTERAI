#!/usr/bin/env bash
# q4/launch.sh <log> <name,name,...>   (run with setsid nohup ... &)
cd "$(dirname "$0")/.." || exit 1
source tools/env.sh; export Q4_ONLY="$2"
"$MODAL" run q4/modal_q4.py > "$1" 2>&1
rc=$?
echo "run rc=$rc" >> "$1"
exit "$rc"
