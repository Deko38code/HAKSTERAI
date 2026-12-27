"""In the box: what a new screenshot costs per layout.  old, warm: the old layout with everything before the screenshot already cached (as the live server
has it), only the screenshot and the words read. single: the screenshot first, so everything after it is read again, with 12 / 100 / 300 earlier turns."""
import json, sys, time, uuid, statistics as st
port = sys.argv[1]; sys.argv = ["histab", port, "/w/g3", "cases10.json", "live server prompt, 12 collapsed turns"]; import histab
def timed(m, salt): t = time.perf_counter(); histab.ask(m, salt, 1); return (time.perf_counter() - t) * 1e3
def longer(m, k):       # k more earlier turns, as text lines like the ones there
    m = json.loads(json.dumps(m)); t = m[0]["content"][1]["text"]; i = t.index("\n\nEarlier in this session:") + len("\n\nEarlier in this session:")
    line = '\nUser: Taken 0.42 s after your last action. The pointer is at 512,388.\nYou: «click!<｜point｜>[[512,388]]<｜/point｜>»'
    m[0]["content"][1]["text"] = t[:i] + line * k + t[i:]; return m
r = {"old, warm": [], "single, 12 turns": [], "single, 100 turns": [], "single, 300 turns": []}
for c in histab.cases[:12]:
    salt = uuid.uuid4().hex; m = histab.build(c, "asis"); mp = json.loads(json.dumps(m)); mp[-2]["content"][0]["image_url"]["url"] = histab.png(mp[-2]["content"][0]["image_url"]["url"].split(",")[0] and c["messages"][-2]["content"][0]["image_url"]["url"], "poke0")
    histab.ask(mp, salt, 1); r["old, warm"].append(timed(m, salt))            # (the same history read before with another screenshot: cached up to the screenshot)
    s = histab.build(c, "single2"); r["single, 12 turns"].append(timed(s, uuid.uuid4().hex))
    r["single, 100 turns"].append(timed(longer(s, 88), uuid.uuid4().hex)); r["single, 300 turns"].append(timed(longer(s, 288), uuid.uuid4().hex))
for k, v in r.items(): print(f"{k:18s} median {st.median(v):5.0f} ms  (min {min(v):.0f}, max {max(v):.0f})")
