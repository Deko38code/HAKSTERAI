#!/bin/bash
# Timing through everything: the reaction page in Chrome in front, a session through the server with the real mouse:  run_test.sh "<what to say>" [seconds]
cd ~/live/rt
R=$(python3 -c "import json;print(json.load(open(__import__('os').path.expanduser('~/live/endpoint.json')))['relay'])")
export LIVE_KEY=$(python3 -c "import json;print(json.load(open(__import__('os').path.expanduser('~/live/endpoint.json')))['key'])")
open -a "Google Chrome" "http://localhost:18790/"; sleep 3
~/live/mac/.build/release/Live run --relay $R --hid --say "$1" --seconds ${2:-45} --log ~/live/rt/run_$(date +%H%M%S).json "${@:3}"
