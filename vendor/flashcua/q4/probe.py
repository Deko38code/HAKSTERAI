"""How repeatable are the logits? One server, the same prompts again and again: spread of the first token's logprobs, the point where
greedy replies part and how close the two choices were there, and the loss on the recorded replies.

    python probe.py --uds /tmp/vllm.sock --out /tmp/run/x
"""
import argparse, base64, http.client, io, json, math, os, socket, sys, uuid
from pathlib import Path
sys.path.insert(0, "/ril")
from ril_replay import process_image

ap = argparse.ArgumentParser(); ap.add_argument("--uds"); ap.add_argument("--out"); ap.add_argument("--label", default=""); ap.add_argument("--repeat", type=int, default=4)
a = ap.parse_args(); W = Path("/ril/workload"); EP = json.loads((W / "workload.json").read_text())["episodes"][:3]


class Conn(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.sock.settimeout(120); self.sock.connect(a.uds)


c = Conn("localhost", timeout=120)


def call(path, body=None):
    c.request("POST" if body else "GET", path, body=json.dumps(body) if body else None, headers={"Content-Type": "application/json"})
    r = c.getresponse(); d = r.read()
    if r.status != 200: raise RuntimeError(f"{path} {r.status} {d[:500]!r}")
    return json.loads(d)


model = call("/v1/models")["data"][0]["id"]; shots = {}


def parts(k, step, extra=""):
    out = []
    for kind, v in step["segments"]:
        if kind == "t": out.append({"type": "text", "text": v}); continue
        if (k, v) not in shots: shots[k, v] = process_image(W / EP[k]["frames"][v])[0]
        out.append({"type": "image_url", "image_url": {"url": "data:image/png;base64," + shots[k, v]}, "uuid": f"p-{k}-{v}"})
    return out + ([{"type": "text", "text": extra}] if extra else [])


def ask(content, n, salt=None):
    d = call("/v1/chat/completions", {"model": model, "messages": [{"role": "user", "content": content}], "max_tokens": n, "temperature": 0.0, "logprobs": True, "top_logprobs": 10,
                                      **({"cache_salt": salt} if salt else {})})
    return d["choices"][0]["logprobs"]["content"], d["usage"]


res = {"first": [], "replies": [], "scores": []}
for mode in ("cached", "fresh"):
    spreads, flips, parted, gaps = [], 0, [], []
    for k, s in [(k, s) for k in range(3) for s in (0, 2, 5, 9)]:
        step = EP[k]["steps"][s]; runs = [ask(parts(k, step), 24, uuid.uuid4().hex if mode == "fresh" else None)[0] for _ in range(a.repeat)]
        first = [{t["token"]: t["logprob"] for t in r[0]["top_logprobs"]} for r in runs]; top = max(first[0], key=first[0].get)
        v = [f.get(top, -99) for f in first]; spreads.append(max(v) - min(v)); flips += len({r[0]["token"] for r in runs}) > 1
        lp = sorted(first[0].values(), reverse=True)
        base = runs[0]
        for r in runs[1:]:
            n = next((i for i, (x, y) in enumerate(zip(base, r)) if x["token"] != y["token"]), None)
            if n is not None:
                alt = {t["token"]: t["logprob"] for t in base[n]["top_logprobs"]}; parted.append(n); gaps.append(base[n]["logprob"] - alt.get(r[n]["token"], -99))
            else: parted.append(len(base))
        # the same tokens, so the same inputs: how far do the logprobs of the common prefix move between repeats?
        res["first"].append({"tops": first, "tokens": [[t["token"] for t in r] for r in runs], "mode": mode, "ep": k, "step": s, "first_top": v, "margin": lp[0] - lp[1], "parted": parted[-(a.repeat - 1):]})
        print(f"{mode:6s} ep {k} step {s}: first token {top!r} logprob " + " ".join(f"{x:.3f}" for x in v) + f" | margin to 2nd {lp[0] - lp[1]:.3f} | same tokens for {parted[-(a.repeat - 1):]} of 24", flush=True)
    g = sorted(gaps); print(f"{mode}: first-token spread median {sorted(spreads)[len(spreads) // 2]:.3f} max {max(spreads):.3f}, first token flips on {flips} of {len(spreads)} prompts; "
                            f"gap between the two choices where replies part: median {g[len(g) // 2] if g else 0:.3f} max {g[-1] if g else 0:.3f} ({len(g)} of {len(parted)} part)", flush=True)
for k in range(3):
    for s in range(4):
        step = EP[k]["steps"][s]; target = step["recorded_final"]; ids = call("/tokenize", {"model": model, "prompt": target, "add_special_tokens": False})["tokens"]
        d = call("/v1/chat/completions", {"model": model, "messages": [{"role": "user", "content": parts(k, step, target)}], "max_tokens": 1, "temperature": 0.0, "prompt_logprobs": 1})
        pl = d["choices"][0].get("prompt_logprobs") or d.get("prompt_logprobs")
        off = next((o for o in range(0, 12) if all(str(i) in (e or {}) for e, i in zip(pl[len(pl) - len(ids) - o: len(pl) - o], ids))), None)
        if off is None:
            print(f"score ep {k} step {s}: {len(ids)} ids {ids[:6]} not found; the prompt ends with {[list((e or {}).keys()) for e in pl[-6:]]}", flush=True); continue
        t = pl[len(pl) - len(ids) - off: len(pl) - off]; lp = [e[str(i)]["logprob"] for e, i in zip(t, ids)]
        res["scores"].append({"ep": k, "step": s, "tokens": len(ids), "nll": -sum(lp), "top1": sum(e[str(i)]["rank"] == 1 for e, i in zip(t, ids)), "offset": off})
n = sum(x["tokens"] for x in res["scores"])
if n: print(f"loss on the recorded replies {sum(x['nll'] for x in res['scores']) / n:.4f} over {n} tokens, recorded token is the top choice {sum(x['top1'] for x in res['scores']) / n:.1%} (offset {res['scores'][0]['offset']})")
Path(a.out, "probe.json").write_text(json.dumps(res))
