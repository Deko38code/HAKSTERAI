"""The same click cases, unforced (the model writes its own answer), against OpenRouter (DeepSeek's own provider pinned) or a vLLM server.
python ortest.py <openrouter[:provider] | http://host:port> <dir> <cases.json> <case name> <modes> [threads]   (START / N env: a slice of the cases)"""
import json, os, sys, uuid, urllib.request, concurrent.futures as cf, time
where, D, F, NAME, modes = sys.argv[1:6]; T = int(sys.argv[6]) if len(sys.argv) > 6 else 8
sys.argv = ["histab", "0", D, F, NAME]; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import histab
KEY = os.environ["OPENROUTER_API_KEY"] if where.startswith("openrouter") else None
def build(c, mode):
    m = histab.build(c, mode)
    return m[:-1] if m[-1]["role"] == "assistant" and m[-1]["content"] in ("<｜point｜>", "«click!<｜point｜>", "«") else m
def ask(m):
    if KEY:
        prov = where.split(":", 1)[1] if ":" in where else "deepseek"
        body = dict(model="deepseek/deepseek-v4.1-flash-1214", messages=m, max_tokens=48, temperature=0, reasoning={"enabled": False}, provider={"order": [prov], "allow_fallbacks": False})
        req = urllib.request.Request("https://openrouter.ai/api/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json", "Authorization": f"Bearer {KEY}"})
    else:
        body = dict(model="m", messages=m, max_tokens=48, temperature=0, skip_special_tokens=True, chat_template_kwargs={"reasoning_effort": "none"}, cache_salt=uuid.uuid4().hex)
        req = urllib.request.Request(f"{where}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    for k in range(4):
        try:
            r = json.loads(urllib.request.urlopen(req, timeout=300).read()); return (r["choices"][0]["message"].get("content") or ""), r.get("provider", "")
        except Exception as e:
            err = repr(e) + (e.read().decode()[:200] if hasattr(e, "read") else ""); time.sleep(2 + 3 * k)
    return "ERROR " + err, ""
S, N = int(os.environ.get("START", "0")), int(os.environ.get("N", "999"))
jobs = [(c, mode) for c in histab.cases[S:][:N] for mode in modes.split(",")]
def run(j):
    c, mode = j; text, prov = ask(build(c, mode)); return dict({k: v for k, v in c.items() if k != "messages"}, name=mode, greedy=text, provider=prov, samples=[])
with cf.ThreadPoolExecutor(T) as ex:
    for r in ex.map(run, jobs): print(json.dumps(r), flush=True)
