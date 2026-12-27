#!/usr/bin/env bash
# Detached Modal launches (survive the session): ril/launch.sh <log> <ONLY list> [pear]
cd "$(dirname "$0")/.." || exit 1
source tools/env.sh; export TURNS=40
if [ "${3:-}" = pear ]; then
  ONLY="$2" "$MODAL" run pear_run/modal_pear.py::main > "$1" 2>&1
else
  RIL_ONLY="$2" "$MODAL" run ril/modal_ril.py::main > "$1" 2>&1
fi
rc=$?
echo "run rc=$rc" >> "$1"
exit "$rc"
