"""What .run/deskbench.json says, per setting"""
import json, collections
from pathlib import Path
R = collections.OrderedDict()
for r in json.loads((Path(__file__).parent / ".run/deskbench.json").read_text()): R.setdefault(r["setting"], []).append(r)
for n, x in R.items():
    d = sorted(r["done"] for r in x if r["ok"] and r["done"]); a = [sum("noop!" not in t for t in r["texts"]) for r in x]
    print(f"{n:10s} right {sum(r['ok'] for r in x)} of {len(x)} | Dock {sum(r['ok'] for r in x if r['dock'])} of {sum(r['dock'] for r in x)}, Spotlight only {sum(r['ok'] for r in x if not r['dock'])} of {sum(not r['dock'] for r in x)} | opened Spotlight in {sum(int(r['end']['toggles']) > 0 for r in x if not r['dock'])} | text in the wrong place in {sum(r['stray'] > 0 for r in x)} | {sum(a) / len(a):.1f} actions | done after {d[len(d) // 2] / 1e3 if d else 0:.1f} s | a turn {sorted(r['ms'] for r in x)[len(x) // 2]:.0f} ms")
