"""The index of all session pages in site/live: newest first, refreshes itself."""
import html
import json
import os
import time
from pathlib import Path

root = Path(__file__).resolve().parents[1]
site = root / "site/live"
site.mkdir(parents=True, exist_ok=True)
runs = [root / name / ".run" for name in ("live", "inkling", "deepseek")]
if os.getenv("LIVE_RUN"):
    runs.append(Path(os.environ["LIVE_RUN"]))
rows = []
for p in sorted(site.glob("session_*.html"), key=lambda p: p.stat().st_mtime, reverse=True):
    candidates = [r / (p.stem + ".json") for r in runs]
    sources = [f for f in candidates if f.is_file()]
    if not sources:
        continue
    try:
        L = json.loads(max(sources, key=lambda f: f.stat().st_mtime).read_text())
    except (OSError, json.JSONDecodeError):
        continue
    T = [e for e in L if isinstance(e, dict) and "text" in e and "p" in e]; said = " / ".join(e["say"] for e in T if e.get("say"))
    if not T: continue                                                              # (connections without a single turn)
    acts = sum(e["text"].partition("«")[2].strip() != "noop!»" for e in T); shots = sum("jpg" in e for e in T); hh = p.stem[8:14]
    if len(hh) != 6 or not hh.isdigit(): continue
    rows.append(f"<tr><td><a href='{html.escape(p.name)}'>{hh[:2]}:{hh[2:4]}:{hh[4:6]}</a></td><td>{html.escape(said) or '<i>nothing said</i>'}</td><td class=n>{len(T)}</td><td class=n>{acts}</td><td class=n>{shots}</td></tr>")
(site / "index.html").write_text(f"""<!doctype html><meta charset=utf-8><meta http-equiv=refresh content=10><title>Live sessions</title>
<style>body{{font:14px system-ui,sans-serif;margin:20px}} td,th{{border-bottom:1px solid #ddd;padding:6px 10px;text-align:left}} .n{{text-align:right}} table{{border-collapse:collapse}}</style>
<h2>Live sessions</h2><p>One page per session, made when the session ends. This list refreshes every 10 s. Updated {time.strftime('%H:%M:%S')}.</p>
<table><tr><th>ended</th><th>what you said</th><th class=n>turns</th><th class=n>actions</th><th class=n>screenshots</th></tr>{''.join(rows)}</table>""")
