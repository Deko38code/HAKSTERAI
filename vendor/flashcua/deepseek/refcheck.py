"""In the box: the reference prompt token ids (ref_run.py check) against vLLM's /tokenize of the same chat request.  python refcheck.py <port> <ref ids jsonl> <cases.json> <case name>"""
import json, sys, urllib.request
port, F, CASES, NAME = sys.argv[1:5]; sys.argv = ["histab", port, "/w/g3", CASES, NAME]; import histab
for line in open(F):
    r = json.loads(line); m = histab.build(histab.cases[0], r["name"]); cont = m[-1]["role"] == "assistant"
    body = dict(model="m", messages=m, add_generation_prompt=not cont, continue_final_message=cont, chat_template_kwargs={"reasoning_effort": "none"})
    v = json.loads(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/tokenize", json.dumps(body).encode(), {"Content-Type": "application/json"})).read())["tokens"]
    a = r["ids"]; i = next((k for k in range(min(len(a), len(v))) if a[k] != v[k]), None)
    print(r["name"], "reference", len(a), "vLLM", len(v), "identical" if a == v else f"first difference at {i}: ref {a[i-3:i+5] if i is not None else a[len(v):len(v)+5]} vllm {v[i-3:i+5] if i is not None else v[len(a):len(a)+5]}")
