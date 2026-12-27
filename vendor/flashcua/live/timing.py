"""Where the time goes between "the page turned green" and "the page got the click", from a session recorded on the reaction page (mac/rt):
python timing.py <session json> <log.jsonl of the page>        all times on the server's clock, in ms"""
import json, sys
from pathlib import Path
L = json.loads(Path(sys.argv[1]).read_text()); P = [json.loads(l) for l in Path(sys.argv[2]).read_text().splitlines() if l.strip()]
C = [e for e in L if "clock" in e]; best = min(C, key=lambda e: e["rtt"]); print(f"clock messages: {len(C)}, best round trip {best['rtt']:.1f} ms (offset good to about half of it)")
v = Path(__file__).with_name("viewer.py").read_text(); g = {}; exec(v[v.index("def drawn"):v.index("page = []")], g)
mac = lambda t: t + best["offset"]; wall = lambda t: t - best["clock"] + best["offset"]; g["best"], g["wall"] = best, wall
T = [e for e in L if "text" in e and "p" in e]; did = {}
lo, hi = T[0]["p"] - 1000, T[-1]["end"] + 1000; P = sorted((x for x in P if "t" in x and lo <= wall(x["t"]) <= hi), key=lambda x: x["t"])      # this session's page events only (the page counts rounds from 1 at every load)
for e in L:
    if "did" in e: did.setdefault(e["did"], []).append(e)
for e in T: e["drawn"] = g["drawn"](e)
print(f"turns {len(T)}, barcode read in {sum(e['drawn'] is not None for e in T)}")
age = sorted(mac(e["t_cap"]) - e["drawn"] for e in T if e["drawn"]); up = sorted(e["got"] - mac(e["t_cap"]) for e in T)
q = lambda a, p: a[int(p * (len(a) - 1))]
print(f"picture age when the Mac takes it (taken - drawn): median {q(age,.5):.0f}, p10 {q(age,.1):.0f}, p90 {q(age,.9):.0f}, max {age[-1]:.0f}")
print(f"taken on Mac -> at server: median {q(up,.5):.0f}, p10 {q(up,.1):.0f}, p90 {q(up,.9):.0f}")
print()
print("trial | green -> drawn in a picture the Mac took | taken | at server | P start | first token | end | at Mac | posted | page got click | page says")
for g_ in [x for x in P if x["kind"] == "green"]:
    c = next((x for x in P if x["t"] > g_["t"] and x["kind"] in ("click", "early", "green")), None)
    c = c if c and c["kind"] == "click" else None
    if not c: continue
    G, K = wall(g_["t"]), wall(c["t"])
    f = next((e for e in T if e["drawn"] and e["drawn"] >= G - 1), None)                  # the first turn whose picture shows it green
    acts = [(e, x) for e in T for x in did.get(e["n"], []) if "click!" in e["text"]]
    e, x = min(acts, key=lambda a: abs(mac(a[1]["done"]) - K))                           # the click that the page got ("posted" is taken after the button went up again)
    r = lambda t: f"{t - G:6.0f}"
    print(f"{g_['trial']:5} | first green picture drawn {r(f['drawn'])} (turn {f['n']}) | {r(mac(f['t_cap']))} | {r(f['got'])} | "
          f"{r(e['p'])} | {r(e['first'])} | {r(e['end'])} | {r(mac(x['got']))} | {r(mac(x['done']))} | {r(K)} | {c['ms']:.0f}" + ("" if e["n"] == f["n"] else f"   (clicked in turn {e['n']}, not the first green one)"))
