"""How soon after an action the model says it failed, per variant:  early.py now react"""
import glob, json, re, sys
W = re.compile(r"didn.t|did not|hasn.t|try again|retry|nothing happened|went nowhere|no effect|not registered")
for v in sys.argv[1:]:
    E, acts, waited, files = [], 0, [], 0
    for f in sorted(glob.glob(f".run/real_{v}_[0-9]/*.json")):
        files += 1; last = None
        for x in [x for x in json.load(open(f)).get("turns", []) if x.get("text") and x.get("p")]:
            if "noop!" in x["text"]: continue
            acts += 1
            if last is not None:
                waited.append(x["p"] - last)
                if W.search((x.get("thought") or "").lower()): E.append((x["p"] - last, f.split("/")[-1][:-5], (x.get("thought") or "")[:170].replace("\n", " "), x["text"][:70]))
            last = x["end"]
    waited.sort(); E.sort(); print(f"\n{v}: {files} sessions, {acts} actions; wait before the next action, median {waited[len(waited) // 2]:.0f} ms; says it failed {len(E)} times, within 0.3 s {sum(e[0] < 300 for e in E)}")
    for e in E[:14]: print(f"   {e[0]:5.0f} ms {e[1]:9s} {e[2]!r} -> {e[3]!r}")
