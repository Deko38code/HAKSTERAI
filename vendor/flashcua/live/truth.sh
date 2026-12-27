#!/bin/bash
# Is what the server gets what was on the screen? Pixel by pixel, for every frame it used:  truth.sh <name> [live run arguments]; STAGE="--slides /tmp/ep0 --every 0.25"
cd "$(dirname "$0")"; source ../tools/env.sh; M="${MAC:-${LIVE_TEST_MAC:?Set MAC to your ut host}}"; N=$1; shift; K=$(cat .run/key); E=$(cat .run/endpoint)
timeout 90 ut exec @$M "cd ~/live/mac; export LIVE_KEY=$K; rm -rf /tmp/truth; mkdir -p /tmp/truth; L=.build/release/Live; (\$L stage $STAGE --seconds 14 > /tmp/st.txt &); sleep 1.5; P=\$(grep -o '\"pid\":[0-9]*' /tmp/st.txt | cut -d: -f2); \$L run --relay $E --window \$P --dry --truth /tmp/truth --options '{\"dump\": true, \"effort\": \"${EFFORT:-off}\"}' --say 'watch the pictures and do nothing until something says stop' --seconds 9 --log /tmp/run_truth.json $* > /tmp/truth_out.txt 2>&1; head -1 /tmp/truth_out.txt; cd /tmp && tar czf truth.tgz truth"
rm -rf .run/truth_$N; mkdir -p .run/truth_$N; ut cp $M:/tmp/truth.tgz .run/truth_$N/t.tgz > /dev/null; ut cp $M:/tmp/run_truth.json .run/truth_$N/mac.json > /dev/null; tar xzf .run/truth_$N/t.tgz -C .run/truth_$N 2>/dev/null; sleep 5; cp $(ls -t .run/session_*.json | head -1) .run/truth_$N/server.json
../.venv/bin/python - .run/truth_$N <<'PY'
import base64,io,json,sys,numpy as np
from PIL import Image
d=sys.argv[1]; S=[x for x in json.load(open(d+"/server.json")) if "jpg" in x]; F={x["frame"]:x for x in json.load(open(d+"/mac.json")) if "frame" in x and "tiles" in x}; bad=[]
A=lambda b: np.asarray(Image.open(b).convert("RGB")).astype(int)
for x in S:
    n=x["frame"]
    try: t=A(f"{d}/truth/{n}.jpg")
    except FileNotFoundError: continue
    s=A(io.BytesIO(base64.b64decode(x["jpg"]))); off=(np.abs(s-t).max(2)>40); T=off[:1088,:1920].reshape(34,32,60,32).mean((1,3))>.05; bad.append((n,round(off.mean()*100,2),int(T.sum())))
w=[b for b in bad if b[2]>4]; print(f"{len(bad)} pictures compared, {len(w)} of them wrong; wrong tiles in the worst: {max((b[2] for b in bad),default=0)} of 2040"); print("  (frame, % of pixels, tiles):",w[:14]); print("  how those frames were sent:",[(n,F[n]["tiles"],"H.265" if F[n].get("film") else "tiles",F[n]["bytes"]) for n,_,_ in w[:10] if n in F])
PY
