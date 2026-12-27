"""Scores greedy grounding answers in 0-999 (point tokens or [[x,y]] continuations; 'pixels' in the format's name: pixels)."""
import json, re, sys, collections
rows = collections.OrderedDict(); ex = {}
for l in open(sys.argv[1]):
    r = json.loads(l); t = r["greedy"].split("<｜end▁of▁sentence｜>")[0]; W, H, b = r["W"], r["H"], r["target"]; rel = "pixels" not in r["name"]
    m = re.search(r"click\(\s*\[\s*(\d+)\s*,\s*(\d+)\s*\]", t) or re.search(r"\[\[(\d+),\s*(\d+)\]\]", t) or re.search(r"^(\d+),\s*(\d+)\]\]", t) or re.search(r"\[(\d+),\s*(\d+)\]", t) or re.search(r"click!(\d+),\s*(\d+)", t)
    a = rows.setdefault(r["name"], [0, 0, 0]); a[1] += 1; ex.setdefault(r["name"], t[:100])
    if not m: a[2] += 1; continue
    x, y = int(m[1]), int(m[2])
    if rel: x, y = (x + .5) / 1000 * W, (y + .5) / 1000 * H
    a[0] += b[0] - 1 <= x <= b[2] + 1 and b[1] - 1 <= y <= b[3] + 1
for k, (h, n, none) in rows.items(): print(f"{k:42s} {h}/{n} = {h/n:.1%}  (no click {none})   e.g. {ex[k]!r}")
