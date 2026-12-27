#!/usr/bin/env bash
set -o pipefail
# asr/run.sh <script.py> [args]   on a B300;   asr/run.sh prep [splits]   data and weights (CPU)
cd "$(dirname "$0")/.."; source tools/env.sh
if [ "$1" = other ]; then export OTHER=1; elif [ "$1" = early ]; then export EARLY=$2; elif [ "$1" = shards ]; then export SHARDS=1; elif [ "$1" = prep ]; then export PREP=1 SPLITS="${2-test_clean,test_other}"; else export S="$1" A="${*:2}"; fi
timeout 11000 "$MODAL" run asr/modal_asr.py 2>&1 | grep --line-buffered -av "^│\|^├\|^└\|^✓\|Uploaded\|Created\|modal.com\|^$"
