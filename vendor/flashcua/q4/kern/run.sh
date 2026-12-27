#!/usr/bin/env bash
set -o pipefail
# q4/kern/run.sh <test.py> [nvcc flags]   compile and test on a B300
cd "$(dirname "$0")" || exit 1
source ../../tools/env.sh
T="$1" FLAGS="${*:2}" timeout 900 "$MODAL" run modal_kern.py 2>&1 | grep -v "^│\|^├\|^└\|^✓\|Uploaded\|Created\|modal.com\|^[A-Za-z0-9]\{4,12\}$\|^$"
