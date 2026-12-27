"""In the box: is the drop with image history the model, or how the server runs it? The same 12-turn cases (no system prompt, point forced), run as
  cold:  one cold prefill, all 13 images encoded together (images changed by one pixel: nothing cached)
  incr:  as the live server: the history first (its own request), then the whole prompt: only the newest image encoded, on a cached prefix
  gray:  the 12 history screenshots replaced by plain gray ones of the same size
  text:  the 12 history screenshots replaced by text of about the same number of tokens
  none:  no history (the control)
python histab.py <port> <dir> <cases.json> <case name> [modes]"""
import base64, io, json, sys, urllib.request, uuid, random, re
from PIL import Image
port, D, F, NAME = sys.argv[1:5]; modes = sys.argv[5].split(",") if len(sys.argv) > 5 else ["cold", "incr", "gray", "text", "none"]
cases = [c for c in json.load(open(f"{D}/{F}")) if c["name"] == NAME]; cache = {}
def png(k, mode):
    key = (k, mode)
    if key not in cache:
        im = Image.open(f"{D}/img/{k}.png").convert("RGB")
        if mode == "gray": im = Image.new("RGB", im.size, (128, 128, 128))
        if mode.startswith("poke"): px = im.load(); x = int(mode[4:]); r, g, b = px[x, 0]; px[x, 0] = ((r + 1) % 256, g, b)      # (one pixel: a new image to the caches, the same to the model)
        b = io.BytesIO(); im.save(b, "PNG"); cache[key] = "data:image/png;base64," + base64.b64encode(b.getvalue()).decode()
    return cache[key]
def build(c, mode):
    m = c["messages"]; out = []; last = max(i for i, x in enumerate(m) if x["role"] == "user")
    for i, x in enumerate(m):
        if not isinstance(x["content"], list): out.append(x); continue
        parts = []
        for p in x["content"]:
            if p.get("type") != "image_url": parts.append(p); continue
            k = p["image_url"]["url"]; cur = i == last
            if mode == "text" and not cur: parts.append({"type": "text", "text": " ".join(["screen"] * 180)}); continue
            parts.append({"type": "image_url", "image_url": {"url": png(k, "orig" if mode.startswith("fill") else "poke0" if mode == "cold" else "poke1" if mode == "incr" else "gray" if mode == "gray" and not cur else "orig")}})
        out.append(dict(x, content=parts))
    if mode == "none": out = [x for i, x in enumerate(out) if i >= last]
    COLL = {"type": "text", "text": "This screenshot has been collapsed."}
    if mode == "tfirst": out = [x for i, x in enumerate(out) if i >= last]; out[0] = dict(out[0], content=out[0]["content"][::-1])
    if mode.startswith("after"): out = [x for i, x in enumerate(out) if i >= last]; c0 = out[0]["content"]; out[0] = dict(out[0], content=[c0[0], {"type": "text", "text": " ".join(["screen"] * int(mode[5:])) + "\n\n"}] + c0[1:])
    if mode in ("first12", "coll12"):      # the 12 earlier turns with their screenshots collapsed; first12 also moves the current screenshot to the very start
        img = out[last]["content"][0]; out = [dict(x, content=[p if p.get("type") != "image_url" else COLL for p in x["content"]]) if isinstance(x["content"], list) and i < last else x for i, x in enumerate(out)]
        if mode == "first12":
            f = next(i for i, x in enumerate(out) if x["role"] == "user"); out[f] = dict(out[f], content=[img] + (out[f]["content"] if isinstance(out[f]["content"], list) else [{"type": "text", "text": out[f]["content"]}]))
            out[last] = dict(out[last], content=out[last]["content"][1:])
    if mode in ("single", "syscur", "sysonly"):   # history as text after the current screenshot, in the one user message (single: the system prompt there too)
        sysm = [x for x in out if x["role"] == "system"]; conv = [x for x in out if x["role"] != "system"]; li = max(i for i, x in enumerate(conv) if x["role"] == "user")
        txt = lambda x: x["content"] if isinstance(x["content"], str) else " ".join(p["text"] for p in x["content"] if p.get("type") == "text")
        hist = "\n".join(("User: " if x["role"] == "user" else "You: ") + txt(x) for x in conv[:li])
        cur = conv[li]["content"]; parts = [cur[0]] + ([{"type": "text", "text": "\n\n" + txt(sysm[0])}] if mode == "single" and sysm else []) + ([{"type": "text", "text": "\n\nEarlier in this session:\n" + hist}] if hist and mode != "sysonly" else []) + [dict(cur[1], text="\n\n" + cur[1]["text"])]
        out = ([] if mode == "single" else sysm) + [dict(conv[li], content=parts)] + conv[li + 1:]
    if mode == "single2":   # as the live server renders it: the screenshot, the system prompt, the two examples under their own heading, the session so far, the words
        sysm = [x for x in out if x["role"] == "system"]; conv = [x for x in out if x["role"] != "system"]; li = max(i for i, x in enumerate(conv) if x["role"] == "user")
        txt = lambda x: x["content"] if isinstance(x["content"], str) else " ".join(p["text"] for p in x["content"] if p.get("type") == "text")
        EX = ("Click the Downloads folder in the sidebar.", "Open the second file."); pairs = [(conv[i], conv[i + 1]) for i in range(0, li - 1, 2)]
        line = lambda u, a: "\nUser: " + txt(u).replace("This screenshot has been collapsed.", "").strip() + "\nYou: " + txt(a)
        ex = "".join(line(u, a) for u, a in pairs if txt(u) in EX); hist = "".join(line(u, a) for u, a in pairs if txt(u) not in EX)
        system = txt(sysm[0]).split("\n\nThe first two exchanges below")[0]
        text = "\n\n" + system + "\n\nExamples of the answer form, from another session:" + ex + ("\n\nEarlier in this session:" + hist if hist else "") + "\n\n" + conv[li]["content"][1]["text"]
        out = [dict(conv[li], content=[conv[li]["content"][0], {"type": "text", "text": text}])] + conv[li + 1:]
    if mode.startswith("fill"): out = [{"role": "user", "content": " ".join(["screen"] * int(mode[4:]))}, {"role": "assistant", "content": "«noop!»"}] + [x for i, x in enumerate(out) if i >= last]
    return out
def ask(m, salt, max_tokens=16):
    cont = m[-1]["role"] == "assistant"
    body = dict(model="m", messages=m, max_tokens=max_tokens, temperature=0, skip_special_tokens=False, add_generation_prompt=not cont, continue_final_message=cont,
                chat_template_kwargs={"reasoning_effort": "none"}, cache_salt=salt)
    r = urllib.request.Request(f"http://127.0.0.1:{port}/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(r, timeout=300).read())["choices"][0]["message"]["content"]
if __name__ == "__main__":
    N = int(__import__('os').environ.get('N', '999'))
    for c in cases[int(__import__('os').environ.get('START', '0')):][:N]:
        for mode in modes:
            m = build(c, mode); salt = uuid.uuid4().hex
            if mode == "incr":
                last = max(i for i, x in enumerate(m) if x["role"] == "user"); ask(m[:last] + [{"role": "user", "content": "x"}], salt, 1)   # (the history: prefilled and cached on its own)
            print(json.dumps(dict({k: v for k, v in c.items() if k != "messages"}, name=mode, greedy=ask(m, salt), samples=[])), flush=True)
