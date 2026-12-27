"""What V and A cost each other: GPU times of the last session's long actions.   along.py <events dir>..."""
import json,sys,statistics as st
for d in sys.argv[1:]:
    E=[json.loads(l) for l in open(d+"/events.gpu.jsonl")]; G=sorted((e for e in E if e.get("lane")=="gpu"),key=lambda e:e["t0"]); ms=lambda e:(e["t1"]-e["t0"])/1e6; nt=lambda e:(e.get("m") or {}).get("ntok",0)
    t1=G[-1]["t1"]; G=[e for e in G if t1-e["t0"]<12e9]; V=[e for e in G if e["n"]=="gpu.vision_encoder"]; A=[e for e in G if e["n"]=="gpu.llm_forward" and nt(e)<=8]
    step=[(b["t0"]-a["t0"],a,b) for a,b in zip(A,A[1:]) if b["t0"]-a["t0"]<40e6]; hit=lambda a,b: any(v["t0"]<b["t0"] and v["t1"]>a["t0"] for v in V)
    on=[s/1e6 for s,a,b in step if hit(a,b)]; off=[s/1e6 for s,a,b in step if not hit(a,b)]; q=lambda v,p: sorted(v)[int(p*(len(v)-1))] if v else float("nan"); va=[ms(v) for v in V if any(v["t0"]<a["t1"] and v["t1"]>a["t0"] for a in A)]; vo=[ms(v) for v in V if not any(v["t0"]<a["t1"] and v["t1"]>a["t0"] for a in A)]
    L=[ms(e) for e in E if e["n"]=="gpu.vision_encoder.launch"][-60:]
    print(f"{d[-16:]}: A step without V {q(off,.5):.2f} ms (n={len(off)}), with V {q(on,.5):.2f} (p90 {q(on,.9):.2f}, max {q(on,1):.2f}, n={len(on)}); V alone {q(vo,.5):.1f} ms, beside A {q(va,.5):.1f} (max {q(va,1):.1f}, n={len(va)}); V's launch on the CPU {q(L,.5):.1f}")
