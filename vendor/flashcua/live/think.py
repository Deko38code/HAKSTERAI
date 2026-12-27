import json,glob,os,sys
f=sys.argv[1] if len(sys.argv)>1 else max(glob.glob(".run/session_*.json"),key=os.path.getmtime); L=json.load(open(f)); T=[x for x in L if "p" in x and "first" in x]; print(f[-11:],len(T),"turns"); t0=T[0]["p"] if T else 0; last=None; k=0
for x in L:
    if "sentence" in x: print(f"{(x['got']-t0)/1e3:7.2f}s >>> HEARD {x['sentence']!r}")
    elif "p" in x and "first" in x:
        if x["text"]==last and "noop" in x["text"] and not x["say"]: k+=1; continue
        if k: print(f"            (the same {k} more times)"); k=0
        last=x["text"]; print(f"{(x['p']-t0)/1e3:7.2f}s {x['text'][:130]!r}"+(f" [told: {x['say'][:120]}]" if x["say"] else "")+f"\n              thought: {x.get('thought','')[:420]!r}")
