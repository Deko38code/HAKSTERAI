#!/bin/bash
# First clicks with the picture and the thought kept for every miss:  misses.sh <runs> <more options, as ", "k": v">
cd "$(dirname "$0")"; mkdir -p .run/miss; rm -f .run/miss/*; for i in $(seq 1 $1); do STAGE="--aim" timeout 40 ./mactest.sh first 1.3 --say "click the target" --options "{\"dump\": true$2}" > .run/first.txt 2>&1; sleep 3.5; python3 - $i <<'PY'
import json,glob,os,sys,base64,io
E=[json.loads(l) for l in open(".run/first.txt") if l.startswith('{"') and '"hit"' in l]; e=E[0] if E else None; L=[x for x in json.load(open(max(glob.glob(".run/session_*.json"),key=os.path.getmtime))) if "asked" in x]
if not e or not L: print(sys.argv[1],"no click"); sys.exit()
x=next((x for x in L if "click!" in x["text"]),L[0]); print(sys.argv[1],e["target"],"->",e["click"],"hit" if e["hit"] else "MISS",f"({x['tokens']} tok)","" if e["hit"] else x["thought"][:700].replace("\n"," "),flush=True)
if not e["hit"]: open(f".run/miss/{sys.argv[1]}.jpg","wb").write(base64.b64decode(x["jpg"])); open(f".run/miss/{sys.argv[1]}.txt","w").write(x["asked"]+"\n#### "+x["thought"]+"\n"+x["text"])
PY
done
