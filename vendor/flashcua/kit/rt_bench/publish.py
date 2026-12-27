#!/usr/bin/env python3
"""Copy every run's dashboard into site/ and write an index page.

    python rt_bench/publish.py            # refresh site/
    python -m http.server 8765 -d site    # serve it
"""
import html
import json
import shutil
import statistics as st
from pathlib import Path

import os

ROOT = Path(os.environ.get("RT_BASE", Path(__file__).resolve().parents[2]))
site = ROOT / "site"
site.mkdir(exist_ok=True)
rows = []
for dash in sorted((ROOT / "runs").glob("*/dashboard.html"), key=lambda p: p.stat().st_mtime, reverse=True):
    name = dash.parent.name
    shutil.copyfile(dash, site / f"{name}.html")
    c = json.loads((dash.parent / "client.json").read_text())
    rs = [r for r in c["requests"] if r.get("t_first_token")]
    ttft = st.median((r["t_first_token"] - r["t_send"]) / 1e6 for r in rs)
    a = c["args"]
    rows.append(
        f"<tr><td><a href='{name}.html'>{html.escape(name)}</a></td><td>{html.escape(a.get('label', ''))}</td>"
        f"<td>{html.escape(str(a.get('model')))}</td><td class=n>{len(rs)}</td><td class=n>{ttft:.0f} ms</td></tr>"
    )
(site / "index.html").write_text(
    "<!doctype html><meta charset=utf-8><title>Real-time vLLM profiles</title>"
    "<style>body{font:15px system-ui;max-width:900px;margin:40px auto;padding:0 16px}"
    "td,th{padding:6px 14px 6px 0;text-align:left;border-bottom:1px solid #8884}.n{text-align:right}</style>"
    "<h1>Real-time vLLM profiles</h1><table><tr><th>Run</th><th>Machine</th><th>Model</th>"
    "<th class=n>Turns</th><th class=n>Median first token</th></tr>" + "".join(rows) + "</table>"
)
print(f"published {len(rows)} runs to {site}")
