from pathlib import Path
import json,sys
for r in json.load(open(f"{Path(__file__).resolve().parent}/.run/deskbench.json")):
    T=r["texts"]; k=[]
    for t in T:
        if k and k[-1][0]==t: k[-1][1]+=1
        else: k.append([t,1])
    print(r["setting"][:1],f"{r['task']:6s}","dock" if r["dock"] else "spot","OK" if r["ok"] else "NO",("stray "+repr(r["end"]["stray"][:16])) if r["end"]["stray"] else "","|"," ; ".join(f"{t[:56]}"+(f" x{n}" if n>1 else "") for t,n in k[:8]))
