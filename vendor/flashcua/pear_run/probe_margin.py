"""At the first character where two greedy replies to the same request differ, ask the reference server (no drafter)
for the next token's top-5 log-probabilities after the common prefix: a near-tie, or a clear winner?"""
import http.client, json, sys
sys.path.insert(0, "/kitdata/src/vllm/rt_bench")
import cua_replay as cr
from pathlib import Path

pairs = json.load(open(sys.argv[1]))          # {name: {"ref": {turn: reply}, "other": {turn: reply}}}
ep = Path("/kitdata/episode")
cfg = json.loads((Path(cr.__file__).parent / "cua_prompt.json").read_text())
responses = json.loads((ep / "responses.json").read_text())["model_responses"]
summary = json.loads((ep / "summary.json").read_text())
instruction = (f"Complete the task '{summary['task'].split('@')[0].replace('_', ' ')}' "
               f"in the open application ({summary['env'].split('@')[0]}).")
shots, mime = [], None
for i in range(40):
    b64, n, mime = cr.process_image(ep / f"frame_{i:05d}.png", "png", 90, None)
    shots.append(b64)
conn = http.client.HTTPConnection("127.0.0.1", 8000, timeout=900)
conn.request("GET", "/v1/models"); model = json.loads(conn.getresponse().read())["data"][0]["id"]

def top(step, prefix, think):
    msgs = cr.build_messages(cfg["system_prompt"], cfg["collapsed_text"], instruction, shots[: step + 1], responses, 20, 10, mime=mime)
    msgs = list(msgs) + [{"role": "assistant", "content": ("<think>\n\n</think>\n\n" if think else "") + prefix}]
    body = {"model": model, "messages": msgs, "max_tokens": 1, "temperature": 0.0, "logprobs": True, "top_logprobs": 5,
            "continue_final_message": True, "add_generation_prompt": False, "chat_template_kwargs": {"enable_thinking": False}}
    conn.request("POST", "/v1/chat/completions", body=json.dumps(body), headers={"Content-Type": "application/json"})
    r = conn.getresponse(); d = json.loads(r.read())
    if r.status != 200:
        return [("ERR " + json.dumps(d)[:200], 0.0)]
    lp = d["choices"][0]["logprobs"]["content"][0]["top_logprobs"]
    return [(x["token"], round(x["logprob"], 3)) for x in lp]

out = {}
for name, pr in pairs.items():
    A, B = pr["ref"], pr["other"]
    rows = []
    ctl = [t for t in sorted(A, key=int) if t in B and A[t] == B[t]][:3]
    for t in ctl:   # control: an identical reply, cut at 60%: does the top token continue the reply?
        cut = int(len(A[t]) * 0.6)
        for think in (False, True):
            rows.append(dict(kind="control", turn=t, think=think, next=A[t][cut:cut + 12], top=top(int(t), A[t][:cut], think)))
    for t in [t for t in sorted(A, key=int) if t in B and A[t] != B[t]][:14]:
        a, b = A[t], B[t]
        i = next((k for k, (c, d) in enumerate(zip(a, b)) if c != d), min(len(a), len(b)))
        for think in (False, True):
            rows.append(dict(kind="diverge", turn=t, think=think, at=i, frac=round(i / max(len(a), 1), 2), tail=a[max(0, i - 25):i],
                             ref_next=a[i:i + 14], other_next=b[i:i + 14], top=top(int(t), a[:i], think)))
    out[name] = rows
    print(name, "done", len(rows), flush=True)
json.dump(out, open(sys.argv[2], "w"))
