import json,sys,statistics as st,glob,os
for n in sys.argv[1:]:
    L=json.load(open(f".run/mac_{n}.json")); off=L[0]["offset"]; f=max(glob.glob(".run/session_*.json"),key=os.path.getmtime)
    F={x["frame"]:x for x in L if "frame" in x and "t" in x}; B=[x for x in F.values() if x["tiles"]>300][1:]; q=lambda v,p: sorted(v)[int(p*(len(v)-1))] if v else float("nan")
    got={x["seen"][0]:x["seen"] for x in L if "seen" in x}
    print(f"{n}: {len(B)} large changes, {sum(x['film'] for x in B)} as H.265; KB median {q([x['bytes']/1e3 for x in B],.5):.0f} max {q([x['bytes']/1e3 for x in B],1):.0f}; on the Mac {q([x['ready']-x['t'] for x in B],.5):.1f} ms (max {q([x['ready']-x['t'] for x in B],1):.1f})", end="")
    v=[got[x["frame"]][1]-off-x["t"] for x in B if x["frame"] in got]; w=[got[x["frame"]][2]-got[x["frame"]][1] for x in B if x["frame"] in got]
    if v: print(f"; taken -> all of it at the server {q(v,.5):.1f} ms (p90 {q(v,.9):.1f}, max {max(v):.1f}); unpacked there {q(w,.5):.1f} ms (max {max(w):.1f})")
    else: print()
