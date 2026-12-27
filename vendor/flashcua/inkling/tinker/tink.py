"""Inkling 2 Small on Tinker (Thinking Machines' own serving), in Thinking Machines' own prompt format (tinker_cookbook's tml_v0 renderer):
one screenshot and the request in, one action out. Used by loop.py (live on the Mac) and check.py (saved frames)."""
import os, re, time
import tinker
from tinker_cookbook import renderers, tokenizer_utils
MODEL = "thinkingmachines/Inkling-2-Small"
SYSTEM = ("You control a Mac by answering with exactly one action. Coordinates are pixels of the screenshot, which is {W}x{H}: x from 0 (left) to {W1}, y from 0 (top) to {H1}.\n"
          "Actions:\nclick(x, y)\ntype(\"text\")\nkey(\"cmd+space\")\nwait()\ndone(\"what you did\")\nAnswer with the action only.")
_tok = tokenizer_utils.get_tokenizer(MODEL); R = renderers.get_renderer("tml_v0", _tok)
_sc = tinker.ServiceClient().create_sampling_client(base_model=MODEL)

def act(image, task, history=(), effort=0.0, temperature=0.0, max_tokens=None, think=False, n=1):
    """-> (text, ms). image: PIL; history: earlier actions as text (no old screenshots). think=False: its answer is opened for it, no reasoning (as our live server)"""
    max_tokens = max_tokens or (500 if think else 30)
    W, H = image.size; msgs = [{"role": "system", "content": SYSTEM.format(W=W, H=H, W1=W - 1, H1=H - 1)}]
    for t, a in history: msgs += [{"role": "user", "content": t}, {"role": "assistant", "content": a}]
    msgs.append({"role": "user", "content": [{"type": "image", "image": image}, {"type": "text", "text": task}]})
    p = R.build_generation_prompt(msgs, effort=effort)
    if not think: p = tinker.ModelInput(chunks=[*p.chunks, tinker.types.EncodedTextChunk(tokens=_tok.encode("<|message_model|><|content_text|>", add_special_tokens=False))])
    t0 = time.time()
    r = _sc.sample(p, n, tinker.types.SamplingParams(max_tokens=max_tokens, temperature=temperature, top_p=0.95 if temperature else 1.0, stop=R.get_stop_sequences())).result()
    texts = []
    for sq in r.sequences:
        raw = _tok.decode(sq.tokens); text = raw.split("<|content_text|>")[-1] if think else raw; texts.append(re.sub(r"<\|[a-z_0-9]+\|>", "", text).strip())
    return (texts if n > 1 else texts[0]), (time.time() - t0) * 1e3

def click_of(text):
    m = re.search(r"click\(\s*(\d+)\s*,\s*(\d+)\s*\)", text); return (int(m[1]), int(m[2])) if m else None
