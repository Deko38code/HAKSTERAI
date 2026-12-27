"""Scores grounding answers given in 0-999 (DeepSeek's point tokens, or click!X,Y digits): hit = the click lands in the target's box."""
import json, re, sys, collections
def point(t):
    t = (t or "").split("<｜end▁of▁sentence｜>")[0]
    m = re.search(r"\[\[(\d+),\s*(\d+)\]\]", t) or re.search(r"click!\s*(\d+)\s*,\s*(\d+)", t)
    return (int(m[1]), int(m[2])) if m else None
rows = collections.OrderedDict()
for l in open(sys.argv[1]):
    r = json.loads(l); W, H, b = r["W"], r["H"], r["target"]; a = rows.setdefault(r["name"], dict(g=[], s=[], none=0))
    for k, ts in (("g", [r["greedy"]]), ("s", r["samples"])):
        for t in ts:
            p = point(t)
            if p is None: a["none"] += 1; a[k].append(False); continue
            x, y = (p[0] + .5) / 1000 * W, (p[1] + .5) / 1000 * H; a[k].append(b[0] - 1 <= x <= b[2] + 1 and b[1] - 1 <= y <= b[3] + 1)
print(f"{'format':34s} {'greedy':>8s} {'sampled (t=1)':>14s} {'no click':>9s}")
for k, a in rows.items(): print(f"{k:34s} {sum(a['g']) / len(a['g']):8.1%} {sum(a['s']) / len(a['s']):14.1%} {a['none']:9d}")
