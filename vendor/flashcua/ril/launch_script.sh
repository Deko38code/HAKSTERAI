#!/usr/bin/env bash
# ril/launch_script.sh <log> <script.py> ["args"]: a measurement script on a Modal B300, detached
cd "$(dirname "$0")/.." || exit 1
source tools/env.sh
"$MODAL" run ril/modal_ril.py::script --path "$2" --args "${3:-}" > "$1" 2>&1
rc=$?
echo "run rc=$rc" >> "$1"
exit "$rc"
