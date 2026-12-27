#!/bin/bash
# One session on a web page:  web_test.sh <url> "<what to say>" <seconds> [more flags for Live run]
cd ~/live/rt
R=$(python3 -c "import json;print(json.load(open(__import__('os').path.expanduser('~/live/endpoint.json')))['relay'])")
export LIVE_KEY=$(python3 -c "import json;print(json.load(open(__import__('os').path.expanduser('~/live/endpoint.json')))['key'])")
open -a "Google Chrome" "$1"; sleep 3
~/live/mac/.build/release/Live run --relay $R --hid --say "$2" --seconds ${3:-90} --until-done --log ~/live/rt/run_$(date +%H%M%S).json "${@:4}" 2>&1 | grep -E "answer|done|fail" | tail -2
