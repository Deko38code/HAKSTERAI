#!/bin/bash
# The first click of a session against where the target is:  first.sh <runs> <options>
cd "$(dirname "$0")"; for i in $(seq 1 $1); do STAGE="--aim" timeout 40 ./mactest.sh first 1.3 --say "click the target" --options "$2" > .run/first.txt 2>&1; python3 - <<'PY'
import json
E=[json.loads(l) for l in open(".run/first.txt") if l.startswith('{"') and '"hit"' in l]; e=E[0] if E else None
print(f"{e['target']}->{e['click']}{' hit' if e['hit'] else ' MISS'}" if e else "no click", end="   ", flush=True)
PY
done; echo
