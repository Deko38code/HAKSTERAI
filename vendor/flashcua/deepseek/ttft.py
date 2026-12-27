"""In the box: the time of a cold request (nothing cached, max_tokens 1) per layout.  python ttft.py <port> <cases.json> <case name> <modes> [n]"""
import json, sys, time, uuid, statistics as st
port, F, NAME, modes = sys.argv[1:5]; n = int(sys.argv[5]) if len(sys.argv) > 5 else 10
sys.argv = ["histab", port, "/w/g3", F, NAME]; import histab
for mode in modes.split(","):
    ts = []
    for c in histab.cases[:n]:
        m = histab.build(c, mode); t = time.perf_counter(); histab.ask(m, uuid.uuid4().hex, 1); ts.append((time.perf_counter() - t) * 1e3)
    print(f"{mode:8s} cold request: median {st.median(ts):.0f} ms  (min {min(ts):.0f}, max {max(ts):.0f})", flush=True)
