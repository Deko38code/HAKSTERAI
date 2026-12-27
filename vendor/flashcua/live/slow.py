import json,sys
L=json.load(open(sys.argv[1])); T=[x for x in L if "p" in x and "first" in x]; t0=T[0]["p"]; q=lambda v,p: sorted(v)[int(p*(len(v)-1))] if v else float("nan"); off=min(x["got"]-x["t_cap"] for x in T if x.get("got")); last=None;k=0; a,b=(float(x) for x in (sys.argv[2:4] or (0,1e9)))
for x in L:
    if "sentence" in x: print(f"{(x['got']-t0)/1e3:7.2f}s >>> HEARD {x['sentence']!r}")
    elif "p" in x and "first" in x and a<=(x["p"]-t0)/1e3<=b:
        if x["text"]==last and "noop" in last and not x["say"]: k+=1; continue
        if k: print(f"            ({k} more)"); k=0
        last=x["text"]; print(f"{(x['p']-t0)/1e3:7.2f}s up+{x['got']-x['t_cap']-off if x.get('got') else 0:4.0f} wait {x['p']-(x.get('got') or x['p']):4.0f} P {x['first']-x['p']:4.0f} write {x['end']-x['first']:4.0f} tok {x['tokens']:3d} ctx {x['prompt']:6d} {x['text'][:70]!r}"+(f" [told: {x['say'][:90]}]" if x["say"] else "")+f"\n              {x.get('thought','')[:210]!r}")
for n,v in (("upload above the fastest",[x["got"]-x["t_cap"]-off for x in T if x.get("got")]),("wait",[x["p"]-x["got"] for x in T if x.get("got")]),("P",[x["first"]-x["p"] for x in T]),("write",[x["end"]-x["first"] for x in T]),("tokens",[x["tokens"] for x in T]),("ms a token",[(x["end"]-x["first"])/max(1,x["tokens"]-1) for x in T]),("round trip",[x["rtt"] for x in T])): print(f"{n}: median {q(v,.5):.1f} p90 {q(v,.9):.1f} max {max(v):.1f}")
