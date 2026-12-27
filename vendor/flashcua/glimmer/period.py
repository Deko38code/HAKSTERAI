"""Per-layer period of the verify step in a trace: glk start -> next glk start, by the kernel between them (the layer's attention)."""
import gzip, json, statistics as st, sys
ev = json.load(gzip.open(sys.argv[1]))["traceEvents"]
ks = sorted([e for e in ev if e.get("cat") == "kernel"], key=lambda e: e["ts"])
glk = [i for i, e in enumerate(ks) if "glk" in e["name"]]
res = {}
for a, b in zip(glk, glk[1:]):
    if b - a != 2: continue
    mid = ks[a + 1]
    per = ks[b]["ts"] - ks[a]["ts"]
    if per > 300: continue
    res.setdefault(mid["name"][:50], []).append((per, ks[a]["dur"], mid["dur"], ks[b]["ts"] - (ks[a]["ts"] + ks[a]["dur"])))
for k, v in res.items():
    print(f"{len(v):5d} {k:50s} period {st.median(x[0] for x in v):6.2f}  glk dur {st.median(x[1] for x in v):6.2f}  attn dur {st.median(x[2] for x in v):6.2f}  glk end -> next glk start {st.median(x[3] for x in v):6.2f}")
