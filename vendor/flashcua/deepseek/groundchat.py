"""In the box: grounding cases (chat messages, images by name in <dir>/img) against a server: greedy, then two samples at the card's temperature 1.0.
    python groundchat.py <port> <dir> [names, |-separated]   -> <dir>/results.jsonl"""
import base64, json, sys, urllib.request, concurrent.futures as cf
import os; port, D = sys.argv[1], sys.argv[2]; GREEDY = os.environ.get("GREEDY") == "1"; only = sys.argv[3].split("|") if len(sys.argv) > 3 and sys.argv[3] else None
F = sys.argv[4] if len(sys.argv) > 4 else "cases.json"; cases = [c for c in json.load(open(f"{D}/{F}")) if not only or c["name"] in only]; imgs = {}
def url(k):
    if k not in imgs: imgs[k] = "data:image/png;base64," + base64.b64encode(open(f"{D}/img/{k}.png", "rb").read()).decode()
    return imgs[k]
def run(c):
    m = [dict(x, content=[dict(p, image_url={"url": url(p["image_url"]["url"])}) if p.get("type") == "image_url" else p for p in x["content"]]) if isinstance(x["content"], list) else x for x in c["messages"]]
    cont = m[-1]["role"] == "assistant"; out = {}
    for k, s in (("greedy", dict(temperature=0, n=1)), ("samples", dict(temperature=1.0, top_p=1.0, n=2)))[:1 if GREEDY else 2]:
        body = dict(model="m", messages=m, **({"tools": c["tools"], "tool_choice": "none"} if c.get("tools") else {}), max_tokens=c["max_tokens"], skip_special_tokens=False, add_generation_prompt=not cont, continue_final_message=cont, chat_template_kwargs={"reasoning_effort": "none"}, **s)
        r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
        out[k] = [ch["message"]["content"] for ch in json.loads(urllib.request.urlopen(r, timeout=300).read())["choices"]]
    return dict({k: v for k, v in c.items() if k not in ("messages", "tools")}, greedy=out["greedy"][0], samples=out.get("samples", []))
with open(f"{D}/results_" + F.replace(".json", ".jsonl"), "w") as f, cf.ThreadPoolExecutor(4) as ex:
    for i, r in enumerate(ex.map(run, cases)):
        f.write(json.dumps(r) + "\n")
        if i % 50 == 0: print(i, "done", flush=True)
print("all", len(cases), flush=True)
