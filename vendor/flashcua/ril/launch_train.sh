#!/usr/bin/env bash
cd "$(dirname "$0")/.." || exit 1
source tools/env.sh
"$MODAL" run ril/modal_train.py --args "$2" --script "${3:-train_mtp.py}" > "$1" 2>&1; rc=$?
echo "run rc=$rc" >> "$1"
exit "$rc"
