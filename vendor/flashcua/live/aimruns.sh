#!/bin/bash
# aimruns.sh <runs> <options>: hits, misses, ms per target, tokens a turn
cd "$(dirname "$0")"; for i in $(seq 1 $1); do STAGE="--aim" timeout 60 ./mactest.sh aim 9 --say "complete this aim test, and lets see how good you are." --options "$2" > .run/aim.txt 2>&1; sleep 3; python3 - <<'PY'
import json,glob,os
E=[json.loads(l) for l in open(".run/aim.txt") if l.startswith('{"') and '"hit"' in l]; h=sorted(e["ms"] for e in E if e["hit"]); L=[x for x in json.load(open(max(glob.glob(".run/session_*.json"),key=os.path.getmtime))) if "p" in x and "first" in x]; k=sorted(x["tokens"] for x in L)
print(f"  hits {len(h):2d} misses {len(E)-len(h):2d} | per target median {h[len(h)//2] if h else 0} ms | tokens a turn median {k[len(k)//2] if k else 0} max {k[-1] if k else 0}",flush=True)
PY
done
