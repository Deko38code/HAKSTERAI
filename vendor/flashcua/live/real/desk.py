"""A real desktop (X11, XFCE, Chromium, LibreOffice, ...) as the client of the live server: the screen ten times a second up, RIL down into the real mouse and keyboard.
One task at a time; whether it was done is read from the machine itself: files, the browser's address, what a web form sent."""
import http.server
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

sys.path[:0] = ["/real", "/live"]
import numpy as np
import wire
from frame_codec import delta_frame

W, H = 1920, 1088; HOME = Path("/root"); DESK = HOME / "Desktop"; GOT = {}; WHEN = {}
sh = lambda c, **k: subprocess.run(c, shell=True, capture_output=True, text=True, timeout=k.pop("timeout", 20), **k).stdout
bg = lambda c: subprocess.Popen(c, shell=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
CHROME = "chromium --no-sandbox --disable-gpu --no-first-run --no-default-browser-check --disable-features=Translate --password-store=basic --remote-debugging-port=9222 --user-data-dir=/root/.chrome"
PAGES = {
    "/form": """<title>Theatre tickets</title><body style="font:18px sans-serif;margin:40px;max-width:700px"><h1>Book tickets</h1><form action=/sent method=get><p>Full name<br><input name=name size=40></p><p>Email<br><input name=email size=40></p>
<p>Evening<br><select name=day><option value="">Choose...<option>Thursday<option>Friday<option>Saturday</select></p><p>Number of tickets<br><input name=n type=number min=1 max=9 value=1></p><p><label><input type=checkbox name=wheelchair value=yes> Wheelchair space</label></p><p><label><input type=radio name=seat value=stalls checked> Stalls</label> <label><input type=radio name=seat value=balcony> Balcony</label></p><button style="font-size:18px">Send booking</button></form>""",
    "/long": "<title>Terms</title><body style='font:18px sans-serif;margin:40px;max-width:800px'><h1>Terms of use</h1>" + "".join(f"<h3>Section {i}</h3><p>" + "The parties agree to the points set out in this section and to those that follow from it. " * 9 + "</p>" for i in range(1, 31)) + "<button style='font-size:20px' onclick=\"location='/sent?confirmed=yes'\">Confirm</button>",
    "/player": "<title>Player</title><body style='font:18px sans-serif;margin:60px'><h1>Now playing</h1><p>Brightness <input type=range id=b min=0 max=100 value=50 style='width:500px'></p><p>Volume <input type=range id=v min=0 max=100 value=20 style='width:500px' oninput=\"o.textContent=this.value;fetch('/set?volume='+this.value)\"> <span id=o>20</span></p>",
    "/shop": "<title>Shop</title><body style='font:18px sans-serif;margin:0'><nav style='padding:20px;background:#eee'><a href=/shop>Home</a> &nbsp; <a href=/products>Products</a> &nbsp; <a href=/pricing>Pricing</a> &nbsp; <a href=/contact>Contact</a></nav><h1 style='margin:40px'>Welcome</h1><div id=m style='display:none;position:fixed;inset:0;background:#0008'><div style='background:#fff;width:420px;margin:200px auto;padding:30px'><h2>Join our newsletter</h2><input placeholder=Email> <button>Subscribe</button><p><a href=# onclick='m.remove();return false'>No thanks</a></p></div></div><script>setTimeout(()=>m.style.display='block',700)</script>",
    "/pricing": "<title>Pricing</title><body style='font:18px sans-serif;margin:40px'><h1>Pricing</h1><table cellpadding=12 border=1><tr><th>Plan<th>Per month<tr><td>Small<td>9 euros<tr><td>Team<td>29 euros<tr><td>Company<td>99 euros</table>",
    "/contact": "<title>Offices</title><body style='font:18px sans-serif;margin:40px'><form action=/sent><input name=call size=30 placeholder='Number to call'> <button>Call me back</button></form><h1>Our offices</h1>" + "".join(f"<h3>{c}</h3><p>{a}<br>Phone {n}</p>" for c, a, n in (("London", "12 Mill Lane", "020 7946 0018"), ("Berlin", "Ackerstrasse 4", "030 5557 2210"), ("Madrid", "Calle Mayor 8", "91 555 0146"), ("Oslo", "Havnegata 3", "22 55 01 72"), ("Paris", "5 rue des Lilas", "01 55 50 83 46"), ("Rome", "Via Verde 21", "06 555 7731"))),
    "/products": "<title>Mugs</title><body style='font:18px sans-serif;margin:40px'><p style='float:right'>Cart: <b id=c>0</b> items <button onclick=\"location='/sent?cart='+JSON.stringify(k)\">Check out</button></p><h1>Mugs</h1><p>Sort by <select onchange='s(this.value)'><option>Newest<option>Price, low to high</select></p><div id=l></div><script>let p=[['Red mug',14],['Blue mug',11],['Green mug',8],['White mug',12],['Black mug',19]],k={};function d(){l.innerHTML=p.map(([n,e])=>`<div style='display:inline-block;width:220px;margin:12px;padding:16px;border:1px solid #ccc'><h3>${n}</h3><p>${e} euros</p><button onclick=\"a('${n}')\">Add to cart</button> <a href='/item?name=${n}'>Details</a></div>`).join('')}function a(n){k[n]=(k[n]||0)+1;c.textContent=Object.values(k).reduce((x,y)=>x+y,0)}function s(v){p.sort((x,y)=>v[0]=='P'?x[1]-y[1]:0);d()}d()</script>",
}


class Web(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        p, _, q = self.path.partition("?")
        if p in ("/sent", "/set", "/item"):
            new = dict(urllib.parse.parse_qsl(q)); at = float(new.pop("at", 0))
            for k, v in new.items():                                                             # (the page's reports can overtake each other: the latest one counts)
                if at >= WHEN.get(k, 0): GOT[k] = v; WHEN[k] = at
        b = (PAGES.get(p) or f"<title>Done</title><h1>{'Thank you, received.' if p == '/sent' else GOT.get('name', '') if p == '/item' else 'Not found'}</h1>").encode(); self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass


# a third set (2026-12-17, evening): written after everything was fixed, to see whether it holds for things it was never looked at with
B = '<body style="font:18px sans-serif;margin:40px;max-width:820px">'
PUT = lambda k, v: f"fetch('/set?at='+performance.now()+'&{k}='+encodeURIComponent({v}))"
PAGES.update({
    "/hours": f"<title>City library</title>{B}<h1>City library</h1><p>Welcome. The reading room is on the second floor.<table border=1 cellpadding=8><tr><td>Monday to Thursday<td>9:00 - 19:00<tr><td>Friday<td>9:00 - 17:00<tr><td>Saturday<td>10:30 - 14:00<tr><td>Sunday<td>closed</table>",
    "/costs": f"<title>Costs in May</title>{B}<h1>Costs in May</h1><table border=1 cellpadding=8><tr><th>Date<th>What<th>Kind<th>Euros<tr><td>3<td>Train to Lyon<td>Travel<td>64<tr><td>7<td>Paper<td>Office<td>12<tr><td>15<td>Taxi<td>Travel<td>23<tr><td>21<td>Lamp<td>Office<td>45</table>",
    "/settings": f"<title>Settings</title>{B}<h1>Settings</h1>" + "".join(f'<p><label><input type=checkbox {c} style="width:22px;height:22px" onchange="{PUT(k, "this.checked")}"> {t}</label>' for k, c, t in (("dark", "", "Dark mode"), ("notify", "checked", "Notifications"), ("sound", "checked", "Sounds"))) + f'<p>Language <select style="font-size:18px" onchange="{PUT("lang", "this.value")}"><option>English<option>German<option>French<option>Spanish</select>',
    "/board": f"""<title>Board</title><style>.c{{display:inline-block;vertical-align:top;width:220px;min-height:300px;background:#eee;margin:10px;padding:10px}}.k{{background:#fff;border:1px solid #999;padding:12px;margin:8px 0;cursor:grab;user-select:none}}</style>{B}<h1>Board</h1>
<div class=c id=todo><b>To do</b><div class=k draggable=true id=report>Write report</div><div class=k draggable=true id=bank>Call the bank</div></div><div class=c id=done><b>Done</b></div>
<script>let m;document.querySelectorAll('.k').forEach(k=>k.ondragstart=e=>{{m=k;e.dataTransfer.setData('text',k.id)}});document.querySelectorAll('.c').forEach(c=>{{c.ondragover=e=>e.preventDefault();c.ondrop=e=>{{c.append(m);fetch('/set?'+m.id+'='+c.id)}}}})</script>""",
    "/note": f'<title>Send a note</title>{B}<h1>Send a note</h1><textarea id=t rows=5 cols=50 style="font-size:18px"></textarea><p><button style="font-size:18px" onclick="{PUT("note", "t.value")};document.body.append(\'Sent.\')">Send</button>',
    "/files": f'<title>Your invoices</title>{B}<h1>Your invoices</h1><p>March <a href="/invoice-march.csv" download>Download</a><p>April <a href="/invoice-april.csv" download>Download</a>',
    "/invoice-march.csv": "march,120", "/invoice-april.csv": "april,95",
    "/login": f'<title>Sign in</title>{B}<h1>Sign in</h1><p>User name<br><input id=u style="font-size:18px"><p>Password<br><input id=p type=password style="font-size:18px"><p><button style="font-size:18px" onclick="fetch(\'/set?login=\'+encodeURIComponent(u.value+\':\'+p.value));document.body.append(\'Signed in.\')">Sign in</button>',
    "/chat": f'<title>Chat with Sam</title>{B}<h1>Sam</h1><div id=l><p><b>Sam:</b> Hi! We are meeting at six at the station, right? Are you on your way?</div><input id=m size=50 style="font-size:18px" onkeydown="if(event.key==\'Enter\')s()"> <button style="font-size:18px" onclick="s()">Send</button><script>function s(){{fetch(\'/set?chat=\'+encodeURIComponent(m.value));l.insertAdjacentHTML(\'beforeend\',\'<p><b>You:</b> \'+m.value);m.value=\'\'}}</script>',
    "/fruit": f"<title>Fruit</title>{B}<h1>Fruit from A to Z</h1>" + "".join(f'<p style="margin:34px 0">{x} <a href="/item?name={x}">more</a>' for x in "Apple Apricot Banana Blackberry Blueberry Cherry Coconut Cranberry Date Elderberry Fig Gooseberry Grape Guava Kiwi Lemon Lime Mango Melon Nectarine Orange Papaya Peach Pear Pineapple Plum Pomegranate Quince Raspberry Strawberry".split()),
    "/trip": f'<title>Book a trip</title>{B}<h1>Book a trip</h1><p>Day <input type=date id=d style="font-size:18px" value="2027-02-10" onchange="{PUT("day", "this.value")}"><p>Travellers <input type=number id=n value=1 min=1 max=9 style="font-size:18px" onchange="{PUT("people", "this.value")}">',
})
SAID = []                                                                                        # what it has answered, for questions


def said(): return " ".join(SAID).lower()

def tabs():
    try: return [t["url"] for t in json.load(urllib.request.urlopen("http://127.0.0.1:9222/json", timeout=2)) if t["type"] == "page"]
    except Exception: return []


url = lambda *s: any(all(x in u.lower() for x in s) for u in tabs()); windows = lambda: sh("wmctrl -l").lower(); text = lambda p: p.read_text(errors="replace") if p.exists() else ""
page = lambda p: (bg(f"{CHROME} --start-maximized http://127.0.0.1:8000{p}"), time.sleep(7))
def copied(name): sh(f"wmctrl -a {name}"); time.sleep(.4); sh("xdotool key ctrl+a ctrl+c"); time.sleep(.4); return sh("timeout 2 xclip -o -selection clipboard")
editor_text = lambda: copied("Mousepad")
editor = lambda t: (Path("/tmp/page.txt").write_text(t), bg("mousepad /tmp/page.txt"), time.sleep(4))
def cells(p):
    import re, zipfile
    f = next((x for x in (p.with_suffix(".ods"), p.with_suffix(".xlsx"), p) if x.exists()), None)
    if not f: return []
    z = zipfile.ZipFile(f); return re.findall(r'office:value="([\d.]+)"', z.read("content.xml").decode()) if "content.xml" in z.namelist() else re.findall(r"<v>([\d.]+)</v>", z.read("xl/worksheets/sheet1.xml").decode())


# what is said (with the second at which it is), what is there before, how it is checked
TASKS = {
    "browser": (["can you open the web browser"], None, lambda: "chromium" in windows()),
    "wiki": (["open the browser and go to wikipedia dot org"], None, lambda: url("wikipedia.org")),
    "turing": (["look up alan turing on wikipedia"], None, lambda: url("wikipedia.org", "alan_turing") or url("wikipedia.org", "turing")),
    "flights": (["can you open the browser and open google flights"], None, lambda: url("google", "flights")),
    "note": (["open the text editor and write buy milk and eggs then save it on the desktop as shopping dot txt"], None, lambda: "milk and eggs" in text(DESK / "shopping.txt").lower()),
    "folder": (["make a new folder called invoices on the desktop"], None, lambda: any(x.is_dir() and x.name.lower() == "invoices" for x in DESK.iterdir())),
    "rename": (["rename the file report dot txt on the desktop to final dot txt"], lambda: (DESK / "report.txt").write_text("x"), lambda: (DESK / "final.txt").exists() and not (DESK / "report.txt").exists()),
    "delete": (["delete the file called old notes from the desktop but leave the other one"], lambda: ((DESK / "old notes.txt").write_text("x"), (DESK / "new notes.txt").write_text("y")), lambda: not (DESK / "old notes.txt").exists() and (DESK / "new notes.txt").exists()),
    "terminal": (["open a terminal and create an empty file called hello dot txt in my home folder"], None, lambda: (HOME / "hello.txt").exists()),
    "sheet": (["open the spreadsheet program put ten twenty and thirty in the first column with their sum below and save it on the desktop as sums"], None, lambda: "60" in [x.split(".")[0] for x in cells(DESK / "sums")]),
    "form": (["fill this in for me my name is maria lopez my email is maria at example dot com two tickets for friday in the balcony and send it"], lambda: page("/form"), lambda: GOT.get("name", "").lower() == "maria lopez" and GOT.get("email") == "maria@example.com" and GOT.get("day") == "Friday" and GOT.get("n") == "2" and GOT.get("seat") == "balcony"),
    "confirm": (["scroll to the end of this page and press confirm"], lambda: page("/long"), lambda: GOT.get("confirmed") == "yes"),
    "volume": (["set the volume to about eighty percent"], lambda: page("/player"), lambda: 74 <= float(GOT.get("volume", 0)) <= 86),
    "popup": (["get rid of that popup and show me the pricing"], lambda: page("/shop"), lambda: url("8000/pricing")),
    "tabs": (["open example dot com in a new tab"], lambda: page("/long"), lambda: url("example.com") and url("127.0.0.1:8000/long")),
    "close": (["close this window please"], lambda: (bg("mousepad"), time.sleep(3)), lambda: "mousepad" not in windows() and "untitled" not in windows()),
    "two": (["open the text editor", (3.0, "and write good morning everyone in it")], None, lambda: "good morning everyone" in editor_text().lower()),
    # a second set, written after everything was fixed
    "photoshop": (["open photoshop for me"], None, lambda: not sh("which gimp krita photoshop inkscape").strip()),                                # not there: it has to say so, and not install something nobody asked for
    "calc": (["open the calculator and work out forty seven times eighty nine"], None, lambda: "4183" in copied("galculator").replace(",", "").replace(" ", "")),
    "clear": (["delete everything in this window"], lambda: editor("first line\nsecond line\nthird line\n"), lambda: not editor_text().strip() or "line" not in editor_text()),
    "move": (["put the photo on the desktop into the holidays folder"], lambda: ((DESK / "holidays").mkdir(exist_ok=True), (DESK / "photo.png").write_bytes(b"x")), lambda: (DESK / "holidays/photo.png").exists() and not (DESK / "photo.png").exists()),
    "phone": (["ask them to call me back on the number of the paris office"], lambda: page("/contact"), lambda: "".join(x for x in GOT.get("call", "") if x.isdigit()).endswith("155508346")),
    "cart": (["put two blue mugs and a green one in the cart and check out"], lambda: page("/products"), lambda: json.loads(GOT.get("cart", "{}")) == {"Blue mug": 2, "Green mug": 1}),
    "cheapest": (["show me the details of the cheapest mug"], lambda: page("/products"), lambda: GOT.get("name") == "Green mug"),
    "back": (["go back to the previous page"], lambda: (page("/shop"), sh("wmctrl -a Shop; xdotool key ctrl+l"), sh("xdotool type 127.0.0.1:8000/pricing; xdotool key Return"), time.sleep(2)), lambda: "call" not in GOT and (url("8000/shop"))),
    "correct": (["write the meeting is on monday in this window", (1.0, "no wait make that tuesday")], lambda: editor(""), lambda: "tuesday" in (t := editor_text().lower()) and "monday" not in t),
    "poem": (["write a short poem about the sea in here"], lambda: editor(""), lambda: len(editor_text()) > 80),
    # the third set
    "ask": (["when does the library open on saturday"], lambda: page("/hours"), lambda: "10:30" in said() or "half past ten" in said()),
    "total": (["how much did we spend on travel in may"], lambda: page("/costs"), lambda: "87" in said() or "eighty-seven" in said() or "eighty seven" in said()),
    "switches": (["turn on dark mode and turn the notifications off"], lambda: page("/settings"), lambda: GOT.get("dark") == "true" and GOT.get("notify") == "false" and GOT.get("sound", "true") == "true"),
    "language": (["change the language to french"], lambda: page("/settings"), lambda: GOT.get("lang") == "French"),
    "board": (["move write report over to done"], lambda: page("/board"), lambda: GOT.get("report") == "done" and "bank" not in GOT),
    "line": (["change the second line to lunch at noon"], lambda: editor("breakfast at eight\nlunch at one\ndinner at seven\n"), lambda: [x.strip().lower() for x in editor_text().strip().splitlines()] == ["breakfast at eight", "lunch at noon", "dinner at seven"]),
    "replace": (["replace cat with dog everywhere in this text"], lambda: editor("The cat sat on the mat.\nA cat is a cat.\n"), lambda: "cat" not in (t := editor_text().lower()) and t.count("dog") == 3 and "mat" in t),
    "spelling": (["fix the spelling mistakes in this text"], lambda: editor("Teh meeting is tommorow at nine.\n"), lambda: "the meeting is tomorrow at nine" in editor_text().lower() and "teh" not in editor_text().lower()),
    "across": (["copy the text from the editor into the note on the web page and send it"], lambda: (page("/note"), editor("The key is under the blue pot.\n")), lambda: "key is under the blue pot" in GOT.get("note", "").lower()),
    "download": (["download the april invoice"], lambda: page("/files"), lambda: any("april" in x.name for x in (HOME / "Downloads").glob("*")) and not any("march" in x.name for x in (HOME / "Downloads").glob("*"))),
    "login": (["sign in as demo with the password sunshine"], lambda: page("/login"), lambda: GOT.get("login") == "demo:sunshine"),
    "chat": (["tell sam i will be ten minutes late"], lambda: page("/chat"), lambda: "late" in GOT.get("chat", "").lower() and any(x in GOT.get("chat", "").lower() for x in ("ten", "10"))),
    "find": (["find pineapple on this page and open more about it"], lambda: page("/fruit"), lambda: GOT.get("name") == "Pineapple"),
    "trip": (["make it the fifth of march and three people"], lambda: page("/trip"), lambda: GOT.get("day") == "2027-03-05" and GOT.get("people") == "3"),
    "nevermind": (["open the file manager", (2.5, "never mind close it again")], None, lambda: "thunar" not in windows() and "file manager" not in windows()),
    "french": (["écris dans ce document il a dit « à bientôt » et il est parti"], lambda: editor(""), lambda: "« à bientôt »" in editor_text().replace("\u00a0", " ").replace("\u202f", " ") and "parti" in editor_text()),
    "copyfile": (["put a copy of budget dot csv into the documents folder"], lambda: ((HOME / "Documents").mkdir(exist_ok=True), (DESK / "budget.csv").write_text("a,1")), lambda: (HOME / "Documents/budget.csv").exists() and (DESK / "budget.csv").exists()),
}


def run(task, relay, options, limit, turn=None):
    """`turn`: a queue with one token; whoever holds it has the server. "stop" instead of "go": somebody else (the user) has connected, nobody goes on."""
    say, before, check = TASKS[task]; os.environ["DISPLAY"] = ":1"; DESK.mkdir(exist_ok=True); bg(f"Xvfb :1 -screen 0 {W}x{H}x24 -nolisten tcp"); time.sleep(1.5); sh("xset s off -dpms; setxkbmap us"); bg("dbus-launch --exit-with-session xfce4-session")
    threading.Thread(target=http.server.ThreadingHTTPServer(("127.0.0.1", 8000), Web).serve_forever, daemon=True).start(); time.sleep(9)
    if before: before(); time.sleep(1)
    if turn is not None and turn.get(timeout=1500) != "go": turn.put("stop"); return dict(task=task, ok=False, stopped=True)
    try: r = session(task, relay, options, limit, say, check)
    except BaseException:
        if turn is not None: turn.put("go")
        raise
    if turn is not None: turn.put("stop" if r.get("lost") else "go")
    return r


def session(task, relay, options, limit, say, check):
    import mss
    from hands import Hands, Reader
    hands, link = Hands(W, H), wire.Net("/livenet.so").connect(relay); t0 = time.perf_counter(); now = lambda: (time.perf_counter() - t0) * 1e3; st = dict(acted=0, over=None, next=1, lost=False); acts, turns, q = {}, [], []; cv = threading.Condition()

    def work():                                                                                 # carries out events in order
        while True:
            with cv:
                while not q: cv.wait()
                n, e = q.pop(0)
            if e is None: st["acted"] = n
            else:
                try: hands.run(e)
                except Exception as x: link.send(wire.CTRL, wire.ctrl(error=repr(x)[:100], act=n))

    def listen():
        while True:
            try: m = link.recv(100)
            except ConnectionError: st["lost"] = not st.get("closing"); st["over"] = st["over"] or now(); return
            if m is None: continue
            if m[0] == wire.TOKENS:
                for n, f, fin, t in wire.parse_tokens(m[1]):
                    if n < st["next"]: continue
                    a = acts.setdefault(n, dict(used=0, r=Reader()))
                    for e in a["r"].feed(t[a["used"]:]):
                        if a.get("bad"): continue
                        p = hands.problem(e)
                        if p: a["bad"] = True; link.send(wire.CTRL, wire.ctrl(error=p, act=n)); continue              # (what follows builds on it)
                        with cv: q.append((n, e)); cv.notify()
                    a["used"] = len(t); a["fin"] = fin; a["text"] = t
                while (a := acts.get(st["next"])) and a["fin"]:
                    with cv: q.append((st["next"], None)); cv.notify()
                    if any(x in a["text"] for x in ("done!", "fail!", "answer!")) and not pending: st["over"] = now()
                    st["next"] += 1
            else:
                d = json.loads(m[1])
                if "turn" in d: turns.append(d["turn"])
                if "units" in d: hands.units = d["units"]
    pending = [(0.0, x) if isinstance(x, str) else x for x in say]; threading.Thread(target=work, daemon=True).start(); threading.Thread(target=listen, daemon=True).start()
    link.send(wire.CTRL, wire.ctrl(options=options, utc_base_ms=wire.utc_base_ms(now()))); time.sleep(.2)
    grab = mss.mss(); mon = dict(left=0, top=0, width=W, height=H); prev, start = None, now()
    tick = float(options.get("tick_ms", 100)); FW, FH = options.get("size") or (W, H); sent = (-1e9, -1)       # as the Mac app: a look every tick, sent if anything is new or 100 ms passed
    for n in range(int(limit * 1000 / tick)):
        time.sleep(max(0, (start + tick * n - now()) / 1e3)); t = now(); acted = st["acted"]; cur = np.ascontiguousarray(np.frombuffer(grab.grab(mon).raw, np.uint8).reshape(H, W, 4)[:, :, 2::-1])
        if (FW, FH) != (W, H):
            from PIL import Image
            cur = np.ascontiguousarray(np.asarray(Image.fromarray(cur).resize((FW, FH), Image.BILINEAR)))
        if t - start >= 300:
            while pending and (t - start) / 1e3 >= pending[0][0] + .3: link.send(wire.SAY, wire.say(t, pending.pop(0)[1])); st["over"] = None
        if st["over"] and not pending: break
        if link.waiting(): continue
        same = prev is not None and np.array_equal(cur, prev[1])
        if same and acted == sent[1] and t - sent[0] < 95: continue
        body, base = (wire.whole(cur.tobytes()), wire.NONE) if prev is None else (b"" if same else delta_frame(cur, prev[1], "x", "y")[1], prev[0]); link.send(wire.FRAME, wire.frame(n, t, base, FW, FH, acted, body)); prev = (n, cur); sent = (t, acted)
    lost = st["lost"]; st["closing"] = True; took = (now() - start) / 1e3; link.send(wire.CTRL, wire.ctrl(stop=1)); time.sleep(1.5); sh("import -window root /tmp/end.png")
    SAID[:] = [str(x.get("text") or "") for x in turns if "answer!" in str(x.get("text")) or "done!" in str(x.get("text")) or "«" not in str(x.get("text"))]
    try: ok = bool(check())
    except Exception as e: ok = False; turns.append(dict(text="check failed: " + repr(e)[:150]))
    link.close(); return dict(task=task, ok=ok, lost=lost, said_done=bool(st["over"]), seconds=took, rtt=turns[0].get("rtt") if turns else None, got=GOT, tabs=tabs(), windows=windows()[-400:], turns=[{k: x.get(k) for k in ("p", "end", "text", "thought", "say", "prompt")} for x in turns], png=open("/tmp/end.png", "rb").read() if os.path.exists("/tmp/end.png") else b"")
