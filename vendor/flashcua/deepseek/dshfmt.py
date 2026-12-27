"""In the box: the click cases in DeepSeek Harness's own request form, built from the strings of deepseek-ai/deepseek-harness (9e7a0955): its
system prompt with the macOS computer-use section (rendered by its macosGuidance/formatGuidance), its 33 tools, the session reminders after the
user's words, the computer-use skill read first (its tool result verbatim), then a cua_run_code call whose result is the window screenshot, given as
DSH gives it (the attachment handle text, then the image). The model's next call should click: `win.click([x, y])`, pixels of that screenshot.
python dshfmt.py <port> <dir> <cases.json> <case name> <modes>   modes: off (no thinking) / low / high (DSH's default)   START / N env"""
import json, os, sys, uuid, urllib.request, hashlib
port, D, F, NAME, modes = sys.argv[1:6]; sys.argv = ["histab", port, D, F, NAME]; import histab
S = "/w/dsh"; rd = lambda f: open(f"{S}/{f}").read()
SYSTEM = rd("spec/system-prompt.assembled.template.txt").replace("{{model}}", "deepseek-flash").replace(
    '<<computer-use:dsh-cua section: formatGuidance(macosGuidance("standalone", ...)) rendered separately>>', rd("program_guidance_systemInput_false.txt"))
TOOLS = [{"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["input_schema"]}} for t in json.load(open(f"{S}/spec/tools.wire-messages-api.json"))]
RUNTIME = (rd("spec/user-runtime-context.desktop-template.txt").replace("<CWD>", "/Users/user").replace("<WORKSPACE_ROOT>", "/Users/user").replace("<DSH_INSTALL_ROOT>", "/Applications/DeepSeek Harness.app/Contents/Resources/app")
           .replace("<GUI_URL>", "http://127.0.0.1:7820/"))
CATALOG = rd("spec/user-skill-catalog.desktop-standard-expected.txt")
TIME = "<system-reminder>\nTime sampled while preparing turn 1, step 1: 2026-12-22T10:14:03+05:30[Asia/Kolkata]\nBrowser time zone for this request: Asia/Kolkata. Interpret otherwise-unqualified dates and times in this zone.\nElapsed since the preceding model-visible message: unavailable.\n</system-reminder>"
SKILL = rd("spec/skill-computer-use.tool-result.txt")
def call(i, name, args): return {"role": "assistant", "content": "", "tool_calls": [{"id": f"call_{i}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
CODE = "const app = await cua.getApp('Safari')\nconst [front] = (await app.getWindows()).filter(w => w.isOnScreen)\nconst win = app.getWindow(front.windowId)\ninspect(await win.getScreenshot())"
def build(c):
    m = c["messages"]; last = max(i for i, x in enumerate(m) if x["role"] == "user"); cur = m[last]["content"]; k = cur[0]["image_url"]["url"]
    url = histab.png(k, "orig"); h = hashlib.sha256(url.encode()).hexdigest(); w, ht = c["W"], c["H"]
    handle = (f'Image sha256:{h}; request preview {w}x{ht}px. Normalized copy (read-only; may be resized or re-encoded): "/Users/user/.dsh/attachments/v1/objects/{h[:2]}/{h}" '
              f"({w}x{ht}px, image/png). Source dimensions, format, and byte size may differ. Copy to a writable path ending in .png before editing.")
    task = cur[1]["text"].replace("Click the", "In Safari, click the")
    return [{"role": "system", "content": SYSTEM},
            {"role": "user", "content": [{"type": "text", "text": t} for t in (task, RUNTIME, CATALOG, TIME)]},
            call(1, "skill", {"name": "computer-use"}), {"role": "tool", "tool_call_id": "call_1", "content": SKILL},
            call(2, "cua_run_code", {"code": CODE, "description": "Screenshot the front Safari window"}),
            {"role": "tool", "tool_call_id": "call_2", "content": [{"type": "text", "text": handle}, {"type": "image_url", "image_url": {"url": url}}]}]
def ask(m, effort, salt):
    body = dict(model="m", messages=m, tools=TOOLS, tool_choice="none", max_tokens=400 if effort == "off" else 6000, temperature=0, skip_special_tokens=False,
                chat_template_kwargs={"reasoning_effort": "none" if effort == "off" else effort}, cache_salt=salt)
    r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    try:
        o = json.loads(urllib.request.urlopen(r, timeout=600).read()); x = o["choices"][0]["message"]
        return (x.get("reasoning_content") or x.get("reasoning") or "") + "\n<<answer>>\n" + (x.get("content") or ""), o["usage"]
    except urllib.error.HTTPError as e: return "HTTP " + e.read().decode()[:300], {}
if os.environ.get("CHECK"):
    m = build(histab.cases[0]); body = dict(model="m", messages=m, tools=TOOLS, add_generation_prompt=True, chat_template_kwargs={"reasoning_effort": os.environ["CHECK"]})
    r = json.loads(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/tokenize", json.dumps(body).encode(), {"Content-Type": "application/json"})).read())
    print("prompt tokens", r["count"]); sys.exit()
S0, N = int(os.environ.get("START", "0")), int(os.environ.get("N", "999"))
for c in histab.cases[S0:][:N]:
    for mode in modes.split(","):
        text, usage = ask(build(c), mode, uuid.uuid4().hex)
        print(json.dumps(dict({k: v for k, v in c.items() if k != "messages"}, name=f"dsh-pixels-{mode}", greedy=text.split("<<answer>>")[-1], thought=text.split("<<answer>>")[0][-3000:], usage=usage, samples=[])), flush=True)
