"""One session as a web page: every turn with the screenshot the model got, what it was told, its reasoning, its action, and the times.
python viewer.py <session json> [out.html] [log.jsonl of the reaction page]      (sessions record screenshots with the option "dump")
All times on the server's clock. The Mac's times come over with its clock offset (from its pings: error about half a round trip); the page's wall-clock times
and the barcode in its corner (the time each of its frames was drawn) with the Mac's wall clock."""
import html
import json
import sys
from pathlib import Path

src = Path(sys.argv[1]); out = Path(sys.argv[2]) if len(sys.argv) > 2 else src.with_suffix(".html"); L = json.loads(src.read_text())
C = [e for e in L if isinstance(e, dict) and "clock" in e]; best = min(C, key=lambda e: e["rtt"]) if C else None
mac = (lambda t: t + best["offset"]) if best else None                               # Mac clock -> server clock
wall = (lambda t: t - best["clock"] + best["offset"]) if best else None             # wall clock (Mac, browser) -> server clock
did = {}
for e in L:
    if isinstance(e, dict) and "did" in e: did.setdefault(e["did"], []).append(e)


def drawn(e):
    """the time in the barcode of the reaction page (when that picture was drawn), on the server's clock; None without one"""
    if not (best and e.get("jpg")): return None
    import base64, io
    import numpy as np
    from PIL import Image
    a = np.asarray(Image.open(io.BytesIO(base64.b64decode(e["jpg"]))).convert("RGB")).astype(int); h, w, _ = a.shape; top = a[: h // 6]
    m = (top[..., 0] > 170) & (top[..., 1] < 100) & (top[..., 2] > 170); ys, xs = m.nonzero()
    if len(xs) < 20: return None
    y = int(np.median(ys)); x0, x1 = xs.min(), xs.max(); cw = (x1 - x0 + 1) / 26; v = 0
    for k in range(1, 25):
        x = int(x0 + (k + .5) * cw); v = v * 2 + int(top[max(0, y - 1):y + 2, max(0, x - 1):x + 2].mean() < 110)
    taken = e["t_cap"] + best["clock"]; t = taken - ((taken - v) % (1 << 24))                 # the newest wall time with these bits, not after the picture was taken
    return wall(t) if taken - t < 60000 else None


page = []
if len(sys.argv) > 3 and Path(sys.argv[3]).exists() and wall:
    for l in Path(sys.argv[3]).read_text().splitlines():
        try: page.append(json.loads(l))
        except ValueError: pass
T = [e for e in L if isinstance(e, dict) and "text" in e and "p" in e]
t0 = min([e["got"] for e in T if e.get("got")] + [e["p"] for e in T] + [e["got"] for e in L if isinstance(e, dict) and "sentence" in e and "got" in e] or [0])
esc = lambda s: html.escape(str(s or ""))
T0, T1 = (min(e["p"] for e in T) - 5000, max(e["end"] for e in T) + 5000) if T else (0, 0)
page = [x for x in page if T0 <= wall(x["t"]) <= T1]
s = lambda t: f"{(t - t0) / 1e3:8.3f}" if t else ""
is_compact = bool(T) and all(e.get("format") == "compact" and "raw" in e for e in T)
runtime = ""
timing = "Times in seconds from the first frame at the server, all on the server's clock"
if is_compact:
    timing = "Times are in seconds on the server clock. Zero marks the earliest recorded frame arrival, user message, or prompt start"
    effort = "off" if T[0].get("reasoning") == "none" else esc(T[0].get("reasoning"))
    runtime = f'<p><b>{esc(T[0].get("model"))}</b> · Compact DSML · Reasoning {effort}</p>'
rows = []
for e in L:
    if not isinstance(e, dict): continue
    if "sentence" in e and "got" in e:                                       # heard by the speech recogniser
        rows.append((e["got"], f"<tr class=heard><td class=t>{s(e['got'])}</td><td colspan=5>USER SAID: <b>{esc(e['sentence'])}</b></td></tr>")); continue
    if e not in T: continue
    img = f"<img src='data:image/jpeg;base64,{e['jpg']}' onclick='big(this)'>" if e.get("jpg") else "<i>no screenshot (recorded without dump, or none)</i>"
    told = esc(e.get("stamp")) + (f"<div class=say>user: {esc(e['say'])}</div>" if e.get("say") else "")
    d = drawn(e); mac_t = f"on screen {s(d)}<br>" if d else ""
    mac_t += f"taken on Mac {s(mac(e['t_cap']))} (+{e['got'] - mac(e['t_cap']):.0f} ms to server)<br>" if mac and e.get("t_cap") is not None and e.get("got") else ""
    steps = "".join(f"<br>at Mac {s(mac(x['got']))}, posted {s(mac(x['done']))} (+{mac(x['done']) - e['end']:.0f} ms after end)" for x in did.get(e["n"], [])) if mac else ""
    frame = f"frame {e.get('frame')} at server {s(e.get('got'))}<br>" if not is_compact or e.get("frame") is not None else ""
    times = mac_t + frame + (f"P start {s(e['p'])}<br>first token {s(e['first'])} (+{e['first'] - e['p']:.0f} ms)<br>"
             f"end {s(e['end'])} (+{e['end'] - e['p']:.0f} ms)<br>{e.get('tokens')} tokens, prompt {e.get('prompt')}" + (f"<br>asked again {e['redo']}x" if e.get("redo") else "") + steps)
    noop = "noop!" in e["text"] and "«" in e["text"] and e["text"].partition("«")[2].strip() == "noop!»"
    label = "Message history" if is_compact else "whole prompt"
    asked = f"<details><summary>{label}</summary><pre>{esc(e['asked'])}</pre></details>" if e.get("asked") else ""
    if is_compact:
        if not e.get("jpg") and e.get("frame") is None:
            img = "<i>No image supplied yet</i>"
        told += f'<div class="context">Images in context · {int(e.get("images", 0))}</div>'
        asked = (f'<details><summary>Raw model output</summary><pre>{esc(e["raw"])}</pre></details>'
                 + asked)
    rows.append((e["p"], f"<tr class='{'noop' if noop else ''}'><td class=t>{s(e['p'])}<br>#{e['n']}</td><td>{img}</td><td>{told}</td><td><pre>{esc(e.get('thought', 'Not recorded'))}</pre></td>"
                         f"<td><pre class=act>{esc(e['text'])}</pre>{asked}</td><td class=tm>{times}</td></tr>"))
for x in page:
    if x.get("kind") in ("green", "click", "early"):
        what = {"green": "PAGE: turned green", "click": f"PAGE: got the click, {x.get('ms', 0):.0f} ms after green", "early": "PAGE: click before green"}[x["kind"]]
        rows.append((wall(x["t"]), f"<tr class=page><td class=t>{s(wall(x['t']))}</td><td colspan=5><b>{what}</b></td></tr>"))
rows.sort(key=lambda r: r[0])
extra_css = (" .context{color:#555;margin-top:6px} details{margin-top:6px} summary{cursor:pointer;color:#0457aa} "
             "details pre{max-width:520px;padding:6px;overflow-wrap:anywhere} td{overflow-wrap:anywhere} "
             ".act{max-width:480px;min-width:162px} td:nth-child(3){min-width:130px}" if is_compact else "")
page = f"""<!doctype html><meta charset=utf-8><title>{esc(src.stem)}</title><style>
body{{font:13px system-ui,sans-serif;margin:12px;background:#fafafa}} table{{border-collapse:collapse;width:100%}} td,th{{border:1px solid #ddd;padding:6px;vertical-align:top;background:#fff}}
th{{position:sticky;top:0;background:#eee;text-align:left}} img{{width:420px;cursor:zoom-in;display:block}} pre{{white-space:pre-wrap;margin:0;font:12px ui-monospace,monospace}}
.act{{font-weight:bold;color:#a40}} .t{{font:12px ui-monospace,monospace;white-space:nowrap}} .tm{{font-size:11px;color:#555;white-space:nowrap}} .say{{color:#06c;font-weight:bold;margin-top:4px}}
tr.noop td{{background:#f4f4f4;color:#777}} tr.noop img{{width:200px}} tr.heard td{{background:#e8f2ff}} tr.page td{{background:#eaffea}} #z{{position:fixed;inset:0;background:#000d;display:none;overflow:auto}} #z img{{width:auto;max-width:none;cursor:zoom-out}}
label{{margin-left:16px}}{extra_css}</style>
<h3>{esc(src.name)}: {len(T)} turns, {sum('jpg' in e for e in T)} with their screenshot</h3>{runtime}
<p>{timing}{'' if best else ' (this session has no clock data from the Mac)'}{f"; Mac clock offset from its best ping, round trip {best['rtt']:.1f} ms" if best else ''}. Screenshot = the newest one the model got for that turn; click to enlarge. <label><input type=checkbox onchange="document.body.classList.toggle('h',this.checked)"> hide noop turns</label></p>
<style>body.h tr.noop{{display:none}}</style>
<table><tr><th>time (s)</th><th>screenshot it got</th><th>told with it</th><th>reasoning</th><th>action</th><th>timing</th></tr>{''.join(r for _, r in rows)}</table>
<div id=z onclick="this.style.display='none'"><img id=zi></div>
<script>function big(i){{zi.src=i.src;z.style.display='block'}}</script>"""
out.write_text(page); print(out)
