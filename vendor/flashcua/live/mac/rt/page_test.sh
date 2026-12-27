#!/bin/bash
# One session on one of the test pages:  page_test.sh <page.html> "<what to say>" <WxH sent to the model> [seconds]
cd ~/live/rt
R=$(python3 -c "import json;print(json.load(open(__import__('os').path.expanduser('~/live/endpoint.json')))['relay'])")
export LIVE_KEY=$(python3 -c "import json;print(json.load(open(__import__('os').path.expanduser('~/live/endpoint.json')))['key'])")
open -a "Google Chrome" "http://localhost:18790/$1"; sleep 2.5
~/live/mac/.build/release/Live run --relay $R --hid --size $3 --say "$2" --seconds ${4:-25} --until-done --log ~/live/rt/run_$(date +%H%M%S).json 2>&1 | grep -E "answer|done|fail" | tail -2
