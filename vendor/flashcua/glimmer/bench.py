#!/usr/bin/env python3
"""Muse Glimmer 1.5 against one server: the recorded RIL episodes as chat messages (Glimmer's own template renders them).

  bench.py --uds /tmp/vllm.sock --out DIR [--episodes 3 --turns 12 --max-tokens 256 --effort low] [--long 4 --long-tokens 1024]

ril:  every step of the episodes in order (history of the recording, whatever this model answers), images sent once each and by
      uuid afterwards: time to first token (prefill) and decode speed of the reply.
long: replies forced to --long-tokens tokens (min_tokens), for the steady decode speed.
Speculative decoding counters are read from /metrics before and after each part.
"""
import argparse, base64, http.client, io, json, os, re, socket, time
from pathlib import Path

now = time.monotonic_ns
ROLE = re.compile(r"<\|im_start\|>(system|user|assistant)\n(.*?)(?:<\|im_end\|>\n?|$)", re.S)


def messages(step):
    """The step's prompt (Qwen RIL format, text and image segments) as OpenAI messages; the empty assistant turn at the end is dropped."""
    flat = "".join(v if kind == "t" else f"\x00{v}\x00" for kind, v in step["segments"])
    out = []
    for role, body in ROLE.findall(flat):
        body = body.replace("<|vision_start|>", "").replace("<|vision_end|>", "")
        if role == "assistant":
            body = re.sub(r"^<think>\s*</think>\s*", "", body)
            if not body.strip():
                continue
            out.append({"role": role, "content": body.strip()})
            continue
        parts = []
        for k, piece in enumerate(body.split("\x00")):
            if k % 2:
                parts.append(("i", int(piece)))
            elif piece.strip():
                parts.append(("t", piece))
        out.append({"role": role, "content": parts})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--uds", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--workload", default="/ril/workload")
    ap.add_argument("--episodes", type=int, default=3)
    ap.add_argument("--turns", type=int, default=12)
    ap.add_argument("--max-tokens", type=int, default=256)
    ap.add_argument("--effort", default="low")
    ap.add_argument("--temperature", type=float, default=0.0)
    ap.add_argument("--long", type=int, default=4)
    ap.add_argument("--long-tokens", type=int, default=1024)
    ap.add_argument("--long-effort", default="xhigh")
    ap.add_argument("--label", default="")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    wl = Path(a.workload)
    eps = json.loads((wl / "workload.json").read_text())["episodes"][: a.episodes]
    png = {(k, f): base64.b64encode((wl / name).read_bytes()).decode() for k, ep in enumerate(eps) for f, name in enumerate(ep["frames"])}

    class Unix(http.client.HTTPConnection):
        def connect(self):
            self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.sock.settimeout(self.timeout); self.sock.connect(a.uds)
    conn = Unix("localhost", timeout=300)
    conn.request("GET", "/v1/models"); model = json.loads(conn.getresponse().read())["data"][0]["id"]
    tag, sent = f"{os.getpid()}-{int(time.time())}", set()

    def metrics():
        conn.request("GET", "/metrics"); t = conn.getresponse().read().decode()
        out = {}
        for name in ("num_drafts", "num_draft_tokens", "num_accepted_tokens"):
            m = re.findall(rf"^vllm:spec_decode_{name}_total\{{[^}}]*\}} ([0-9.e+]+)", t, re.M)
            out[name] = sum(map(float, m))
        return out

    def body(k, step, effort, max_tokens, min_tokens=0):
        msgs = []
        for m in messages(step):
            if isinstance(m["content"], str):
                msgs.append(m); continue
            parts = []
            for kind, v in m["content"]:
                if kind == "t":
                    parts.append({"type": "text", "text": v})
                else:
                    img = {"type": "image_url", "image_url": None if (k, v) in sent else {"url": f"data:image/png;base64,{png[k, v]}"}, "uuid": f"{tag}-e{k}-f{v}"}
                    parts.append(img)
            msgs.append({"role": m["role"], "content": parts})
        b = {"model": model, "messages": msgs, "max_tokens": max_tokens, "temperature": a.temperature, "stream": True,
             "stream_options": {"include_usage": True}, "chat_template_kwargs": {"reasoning_effort": effort}}
        if min_tokens:
            b.update(min_tokens=min_tokens, ignore_eos=True)
        return b

    def run(k, step, effort, max_tokens, min_tokens=0):
        imgs = [v for kind, v in step["segments"] if kind == "i"]
        payload = json.dumps(body(k, step, effort, max_tokens, min_tokens)).encode()
        t0 = now()
        conn.request("POST", "/v1/chat/completions", body=payload, headers={"Content-Type": "application/json"})
        r = conn.getresponse()
        if r.status != 200:
            raise SystemExit(f"HTTP {r.status}: {r.read()[:1500]!r}")
        times, text, usage = [], [], None
        while True:
            line = r.readline()
            if not line:
                break
            if not line.startswith(b"data: "):
                continue
            d = line[6:].strip()
            if d == b"[DONE]":
                break
            c = json.loads(d); t = now(); usage = c.get("usage") or usage
            for ch in c.get("choices", ()):
                piece = (ch.get("delta") or {}).get("content") or (ch.get("delta") or {}).get("reasoning_content") or (ch.get("delta") or {}).get("reasoning")
                if piece:
                    times.append(t); text.append(piece)
        r.read()
        sent.update((k, v) for v in imgs)
        u = usage or {}
        n = u.get("completion_tokens", 0)
        ttft = (times[0] - t0) / 1e6 if times else float("nan")
        dec = (n - 1) / ((times[-1] - times[0]) / 1e9) if len(times) > 1 and times[-1] > times[0] else float("nan")
        return {"episode": k, "turn": step["turn"], "images": len(imgs), "prompt": u.get("prompt_tokens", 0), "cached": (u.get("prompt_tokens_details") or {}).get("cached_tokens"),
                "out": n, "ttft_ms": ttft, "total_ms": (now() - t0) / 1e6, "decode_tok_s": dec, "chunks": len(times), "reply": "".join(text)}

    res = {"label": a.label, "ril": [], "long": []}
    # a short throwaway request first (graphs, allocator)
    run(0, eps[0]["steps"][0], a.effort, 16); sent.clear(); tag = tag + "w"

    m0 = metrics()
    for k, ep in enumerate(eps):
        for s, step in enumerate(ep["steps"][: a.turns]):
            x = run(k, step, a.effort, a.max_tokens); res["ril"].append(x)
            print(f"ril ep {k} turn {s:2d} imgs {x['images']:2d} prompt {x['prompt']:6d} cached {x['cached']} ttft {x['ttft_ms']:7.1f} ms  out {x['out']:4d}  "
                  f"decode {x['decode_tok_s']:7.1f} tok/s | {x['reply'].strip().splitlines()[-1][:60] if x['reply'].strip() else ''!r}", flush=True)
    m1 = metrics()
    for j in range(a.long):
        k = j % len(eps); step = eps[k]["steps"][min(len(eps[k]["steps"]) - 1, 2 + 3 * j)]
        x = run(k, step, a.long_effort, a.long_tokens, a.long_tokens); res["long"].append(x)
        print(f"long {j} prompt {x['prompt']:6d} ttft {x['ttft_ms']:7.1f} ms out {x['out']:5d} decode {x['decode_tok_s']:7.1f} tok/s", flush=True)
    m2 = metrics()

    def spec(p, q):
        d = {k: q[k] - p[k] for k in p}
        return {**d, "accept_len": 1 + d["num_accepted_tokens"] / d["num_drafts"] if d["num_drafts"] else None}
    res["spec_ril"], res["spec_long"] = spec(m0, m1), spec(m1, m2)
    med = lambda v: sorted(v)[len(v) // 2] if v else float("nan")
    R, L = res["ril"], res["long"]
    tok = lambda xs: sum(x["out"] - 1 for x in xs if x["out"] > 1) / max(1e-9, sum((x["total_ms"] - x["ttft_ms"]) / 1e3 for x in xs if x["out"] > 1))
    res["summary"] = {
        "ril_steps": len(R), "ril_ttft_med_ms": med([x["ttft_ms"] for x in R]), "ril_ttft_first_ms": R[0]["ttft_ms"] if R else None,
        "ril_out_med": med([x["out"] for x in R]), "ril_decode_tok_s": tok(R), "long_decode_tok_s": tok(L),
        "long_decode_med": med([x["decode_tok_s"] for x in L]), "accept_len_ril": res["spec_ril"]["accept_len"], "accept_len_long": res["spec_long"]["accept_len"]}
    (Path(a.out) / "bench.json").write_text(json.dumps(res, indent=1))
    print("SUMMARY " + json.dumps(res["summary"]), flush=True)


if __name__ == "__main__":
    main()
