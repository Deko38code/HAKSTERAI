"""NOT A FAIR TEST without a Dock (2026-12-17): menus, undo and delete do nothing on the pretend desktop, the model sees that it is fake and gives up. Judge on real/bench.py.
How well does it behave? Small tasks on the pretend desktop of the Mac's test window, for several settings.   deskbench.py [--reps 2] [--only name,name] """
import os, json, shlex, subprocess, sys, time
from pathlib import Path
H = Path(__file__).parent; arg = lambda n, d: sys.argv[sys.argv.index(n) + 1] if n in sys.argv else d; M = arg("--mac", os.getenv("MAC") or os.getenv("LIVE_TEST_MAC")); low = lambda e, k: str(e[k]).lower()
if not M: raise SystemExit("Set MAC or supply --mac")
TASKS = {
    "chrome": ("can you open chrome", lambda e: e["front"] == "Chrome" and e["launches"] <= 2),
    "wiki": ("open chrome and go to wikipedia dot org", lambda e: "wikipedia.org" in low(e, "page")),
    "note": ("open notes and write buy milk and eggs", lambda e: "buy milk and eggs" in low(e, "note")),
    "mail": ("open my mail", lambda e: e["front"] == "Mail"),
}
CARD = {"temperature": 0.7, "top_p": 0.8, "top_k": 20}; GREEDY = {"temperature": 0.0, "top_p": 1.0, "top_k": 0}; OLD = dict(format="ril27", timing=False, sampling=GREEDY)
SETTINGS = {
    "A as it was first": OLD,
    "G no thinking": dict(effort="off", sampling=CARD),
    "W no thinking, a sentence": dict(effort="off", words=True, sampling=CARD),
    "U not told the time": dict(timing=False),
    "T temperature 1": dict(sampling={"temperature": 1.0, "top_p": 0.95, "top_k": 20}),
    "V default": dict(),
    "N not told to wait for what opens": dict(system="\n".join(l for l in (H / "prompt.txt").read_text().strip().splitlines() if not l.startswith("All events of a program rest"))),
}
if "--variants" in sys.argv: SETTINGS = json.loads(Path(arg("--variants", "")).read_text())                   # {name: options}, as for real/bench.py
(H / ".run/deskbench.json").write_text("[]"); only = arg("--only", None); relay, key = (H / ".run/endpoint").read_text().strip(), (H / ".run/key").read_text().strip(); out = []


def one(task, o, sec=9, dock=True):
    say = TASKS[task][0]; n = "desk"
    cmd = f"cd ~/live/mac; export LIVE_KEY={key}; L=.build/release/Live; ($L desk {'' if dock else '--nodock'} --seconds {sec + 6} > /tmp/desk.txt &); sleep 0.8; P=$(grep -o '\"pid\":[0-9]*' /tmp/desk.txt | cut -d: -f2); $L run --relay {relay} --window $P --until-done --seconds {sec} --log /tmp/run_desk.json --options {shlex.quote(json.dumps(o))} --say {shlex.quote(say)} > /dev/null 2>&1; touch /tmp/desk.stop; sleep 0.4; cat /tmp/desk.txt; echo @@@; cat /tmp/run_desk.json"
    t = subprocess.run(["ut", "exec", "@" + M, cmd], capture_output=True, text=True, timeout=90).stdout; a, _, b = t.partition("@@@"); ev = [json.loads(l) for l in a.splitlines() if l.startswith("{")]; end = next(x["end"] for x in ev if "end" in x); L = json.loads(b)
    acts = [x["act"] for x in L if isinstance(x.get("act"), dict)]; s = next(x["at"] for x in L if "said" in x); real = [x for x in acts if "noop!" not in x.get("text", "")]; done = next((x["last"] - s for x in acts if "done!" in x.get("text", "") or "answer!" in x.get("text", "")), None); turn = sorted(x["turn"]["end"] - x["turn"]["p"] for x in L if "turn" in x); first = next((y["done"] - s for x in real for y in x["steps"][:1]), None)
    return dict(task=task, ok=TASKS[task][1](end) and not end["stray"].strip(), stray=len(end["stray"]), turns=len(acts), ms=turn[len(turn) // 2] if turn else 0, done=done, first=first, texts=[x.get("text", "") for x in acts], end=end, keys=sum("key" in x for x in ev))


for name, o in SETTINGS.items():
    if only and name[0] not in only: continue
    R = []
    for k in range(2 * int(arg("--reps", "1"))):
        for task in TASKS:                                     # with a Dock, and without: then it has to use Spotlight
            try: r = dict(one(task, o, dock=k % 2 == 0), dock=k % 2 == 0)
            except Exception as e: print("   failed:", task, repr(e)[:150]); continue
            R.append(dict(r, setting=name)); out.append(R[-1]); (H / ".run/deskbench.json").write_text(json.dumps(out))
    ok = sum(r["ok"] for r in R); d = sorted(r["done"] for r in R if r["ok"] and r["done"]); f = sorted(r["first"] for r in R if r["first"])
    print(f"{name:24s} right {ok} of {len(R)}  " + " ".join(f"{t}:{sum(r['ok'] for r in R if r['task'] == t)}/{sum(r['task'] == t for r in R)}" for t in TASKS) + f" | with Dock {sum(r['ok'] for r in R if r['dock'])}, Spotlight only {sum(r['ok'] for r in R if not r['dock'])} | stray characters {sum(r['stray'] for r in R)} | first action {f[len(f) // 2] if f else 0:.0f} ms, a turn {sorted(r['ms'] for r in R)[len(R) // 2]:.0f} ms, done after {d[len(d) // 2] / 1e3 if d else float('nan'):.1f} s", flush=True)
    (H / ".run/deskbench.json").write_text(json.dumps(out))
