import json,sys
from pathlib import Path
d=Path(__file__).parent.parent/".run"/f"real_{sys.argv[1]}"
for t in sys.argv[2].split(","):
    r=json.loads((d/f"{t}.json").read_text()); print("=====",t,"RIGHT" if r["ok"] else "wrong",{k:r.get(k) for k in ("said_done","seconds","rtt","got","tabs")}); T=r.get("turns",[]); t0=T[0]["p"] if T else 0; last=None; k=0
    for x in T[:int(sys.argv[3]) if len(sys.argv)>3 else 40]:
        if x.get("text")==last and "noop" in last: k+=1; continue
        if k: print(f"         (the same {k} more times)"); k=0
        last=x.get("text") or ""; print(f"{((x.get('p') or t0)-t0)/1e3:6.2f} {last[:140]!r}"+(f" [told: {x['say'][:60]}]" if x.get("say") else "")+f"\n          {(x.get('thought') or '')[:230]!r}")
