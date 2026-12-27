#!/bin/bash
# The same everyday tasks with one thing changed at a time, to see what a change does to everything else:  real/compare.sh <round>
cd "$(dirname "$0")/.."; M=../.modal_venv/bin/modal
python3 - <<'PY'
import json
P=open("prompt.txt").read().strip(); old="After each screenshot answer with exactly one RIL program between « and », nothing else: no explanation, no thinking, no Markdown."
json.dump({"system":P.replace("{FORM}",old)},open(".run/opt_think.json","w")); json.dump({"units":[1000,1000]},open(".run/opt_grid.json","w")); json.dump({},open(".run/opt_now.json","w"))
PY
for v in now grid think; do timeout 1500 $M run real/bench.py --name cmp_${v}_$1 --options "$(cat .run/opt_$v.json)" > .run/real_cmp_${v}_$1.txt 2>&1; done; echo finished > .run/cmp_$1.done
