"""In the box: DeepSeek's own computer-use form (deepseek-harness): the screenshot comes back as the result of a cua_run_code call, the click is TypeScript with
pixel coordinates of that screenshot. With nothing before the request, after an earlier exchange, and after a system prompt: does this form also lose
accuracy when something comes before the screenshot?   python toolfmt.py <port> <dir> <cases.json> <case name> <modes> [START N via env]"""
import json, os, sys, uuid, urllib.request
port, D, F, NAME, modes = sys.argv[1:6]; sys.argv = ["histab", port, D, F, NAME]; import histab
TOOL = {"type": "function", "function": {"name": "cua_run_code", "description": "Run TypeScript statements against the global `cua` object, which controls the computer. Use top-level `await` and "
        "`inspect(...values)` to display selected text and screenshots. Coordinate actions such as `await cua.click([x, y])` take pixels in the latest returned screenshot.",
        "parameters": {"type": "object", "properties": {"description": {"type": "string", "description": "What the code does, in a few words"}, "code": {"type": "string", "description": "TypeScript statements"}},
                       "required": ["description", "code"]}}}
def call(i, desc, code): return {"role": "assistant", "content": "", "tool_calls": [{"id": f"call_{i}", "type": "function", "function": {"name": "cua_run_code", "arguments": json.dumps({"description": desc, "code": code})}}]}
def build(c, mode):
    m = c["messages"]; last = max(i for i, x in enumerate(m) if x["role"] == "user"); cur = m[last]["content"]
    img = {"type": "image_url", "image_url": {"url": histab.png(cur[0]["image_url"]["url"], "orig")}}; ask = cur[1]["text"]
    out = [{"role": "user", "content": ask}, call(1, "Look at the screen", "inspect(await cua.getScreenshot())"), {"role": "tool", "tool_call_id": "call_1", "content": [img]}]
    if mode.endswith("after"): out = [{"role": "user", "content": "Open the browser."}, call(0, "Open the browser", 'await cua.openApp("Safari")'), {"role": "tool", "tool_call_id": "call_0", "content": "ok"}, {"role": "assistant", "content": "Safari is open."}] + out
    if mode.endswith("system"): out = [{"role": "system", "content": "You operate the user's computer for them through the cua_run_code tool."}] + out
    return out
def ask(m, salt):
    body = dict(model="m", messages=m, tools=[TOOL], tool_choice="none", max_tokens=120, temperature=0, skip_special_tokens=False, chat_template_kwargs={"reasoning_effort": "none"}, cache_salt=salt)
    r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    try: return json.loads(urllib.request.urlopen(r, timeout=300).read())["choices"][0]["message"]["content"]
    except urllib.error.HTTPError as e: return "HTTP " + e.read().decode()[:300]
S, N = int(os.environ.get("START", "0")), int(os.environ.get("N", "999"))
for c in histab.cases[S:][:N]:
    for mode in modes.split(","):
        print(json.dumps(dict({k: v for k, v in c.items() if k != "messages"}, name=mode, greedy=ask(build(c, mode), uuid.uuid4().hex), samples=[])), flush=True)
