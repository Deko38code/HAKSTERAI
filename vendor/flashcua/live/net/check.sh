#!/bin/bash
# The connection alone, on the real path (about a minute of B300, no model): see hosts.py. From the Mac: MAC=my-mac ./check.sh
set -euo pipefail
cd "$(dirname "$0")"
source ../../tools/env.sh
./build.sh -q
if [[ -n "${MAC:-}" ]]; then
    export PROBE="ut exec @$MAC ~/live/net/target/release/livenet" SIZES='~/live/net/sizes.txt'
fi
exec "$MODAL" run hosts.py "$@"
