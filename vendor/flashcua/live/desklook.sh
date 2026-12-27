#!/bin/bash
# One task on the pretend desktop, with every prompt and picture the model got:  desklook.sh "<what to say>" [--nodock] ; pictures in .run/seen.png
cd "$(dirname "$0")"; source ../tools/env.sh; M="${MAC:-${LIVE_TEST_MAC:?Set MAC to your ut host}}"; K=$(cat .run/key); E=$(cat .run/endpoint); O=${OPT:-}; [ -n "$O" ] && O=", $O"
timeout 60 ut exec @$M "cd ~/live/mac; export LIVE_KEY=$K; L=.build/release/Live; (\$L desk $2 --seconds 14 > /tmp/desk.txt &); sleep 0.8; P=\$(grep -o '\"pid\":[0-9]*' /tmp/desk.txt | cut -d: -f2); \$L run --relay $E --window \$P --until-done --seconds ${SECONDS_:-4} --options '{\"dump\": true$O}' --log /tmp/run_desk.json --say '$1' > /dev/null; touch /tmp/desk.stop; sleep 0.4; cut -c1-130 /tmp/desk.txt" > .run/desk_events.txt; sleep 5
python3 - <<'PY'
import json,glob,os,base64,io
from PIL import Image, ImageDraw
R=os.getcwd()+"/.run/"; f=max(glob.glob(R+"session_*.json"),key=os.path.getmtime); L=[x for x in json.load(open(f)) if "asked" in x]; print(len(L),"turns, from",f[-11:]); T0=L[0]["p"]
for x in L[:16]: s=x["asked"].split("<|im_start|>")[-2]; print(f"{x['p']-T0:6.0f} ms frame {x['frame']}  {x['text'][:60]:60s} | "+s[-90:].replace("\n","\\n"))
open(R+"asked.txt","w").write(L[min(5,len(L)-1)]["asked"])
ims=[(x,Image.open(io.BytesIO(base64.b64decode(x["jpg"]))).resize((640,363))) for x in L[:12] if "jpg" in x]; W=Image.new("RGB",(1920,383*((len(ims)+2)//3)))
for k,(x,im) in enumerate(ims): W.paste(im,(640*(k%3),383*(k//3)+20)); ImageDraw.Draw(W).text((640*(k%3)+6,383*(k//3)+4),f"{x['p']-T0:.0f} ms -> {x['text'][:80]}".encode("ascii","replace").decode(),fill="white")
W.save(R+"seen.png")
PY
head -14 .run/desk_events.txt
