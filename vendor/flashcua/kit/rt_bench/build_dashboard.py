#!/usr/bin/env python3
"""Turn a profile run directory into a self-contained HTML dashboard.

    python build_dashboard.py runs/base            # writes runs/base/dashboard.html

Inputs in the run directory:
  events.<pid>.jsonl   spans written by vllm/rtprof.py (API server, engine, GPU)
  client.json          per-request client timestamps from loop_client.py

Every timestamp is CLOCK_MONOTONIC nanoseconds, so events are attributed to a
request by time window: the client is sequential, so whatever the server did
between a request's send and its last byte belongs to that request.
"""

import argparse
import bisect
import json
import statistics
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent

# Time-to-first-token stages, in critical-path order. (key, label, group)
TTFT_STAGES = [
    ("net", "Network + request body receive", "net"),
    ("parse", "JSON parse + request validation", "parse"),
    ("imgdec", "Message parse + image decode (all frames in history)", "image"),
    ("tmpl", "Chat template render", "text"),
    ("tok", "Tokenize full prompt", "text"),
    ("mediawait", "Wait for new-frame decode (overlaps template + tokenize)", "image"),
    ("mmproc", "Image hash + cache lookup + preprocess", "image"),
    ("handoff", "Request build + IPC + engine admit (block hashing)", "engine"),
    ("gpu_enc", "Vision encoder (GPU)", "vision"),
    ("gpu_fwd", "LLM prefill forward (GPU)", "llm"),
    ("gpu_smp", "Logits + sampling (GPU)", "llm"),
    ("eng_cpu", "Engine interval outside the listed GPU spans", "engine"),
    ("out", "Output path: IPC, detokenize, SSE, network", "out"),
]

DECODE_STAGES = [
    ("gpu_fwd", "LLM forward (GPU)", "llm"),
    ("gpu_smp", "Logits + sampling (GPU)", "llm"),
    ("gpu_emb", "Token embed (GPU)", "vision"),
    ("gpu_draft", "Speculative drafter (GPU)", "text"),
    ("idle", "Step time outside the listed GPU spans", "engine"),
]

GROUPS = {
    "net": "Client and network",
    "parse": "Request parsing",
    "image": "Image path (CPU)",
    "text": "Template and tokenize",
    "engine": "Engine handoff and overhead",
    "vision": "Vision encoder (GPU)",
    "llm": "LLM (GPU)",
    "out": "Output path",
}


def span_group(name: str) -> str:
    if name.startswith("gpu.vision"):
        return "vision"
    if name.startswith("gpu.embed"):
        return "vision"
    if name.startswith("gpu."):
        return "llm"
    if name.startswith(("engine.encode_send_output", "api.decode_output",
                        "api.process_outputs", "api.sse", "api.http_send")):
        return "out"
    if name.startswith(("engine.", "worker.", "api.process_inputs",
                        "api.encode_send", "api.output_proc", "api.pre_generate")):
        return "engine"
    if name.startswith(("api.image", "api.base64", "mm.", "api.process_for_engine",
                        "api.render_messages", "api.await_media", "api.media_dispatch")):
        return "image"
    if name.startswith(("api.chat_template", "api.tokenize", "api.render_chat")):
        return "text"
    if name.startswith("api.json"):
        return "parse"
    return "net"


def pct(vals, q):
    vals = sorted(v for v in vals if v is not None)
    if not vals:
        return None
    k = (len(vals) - 1) * q
    lo, hi = int(k), min(int(k) + 1, len(vals) - 1)
    return vals[lo] + (vals[hi] - vals[lo]) * (k - lo)


def med(vals):
    vals = [v for v in vals if v is not None]
    return statistics.median(vals) if vals else None


def load_events(run: Path):
    evs = []
    for f in sorted(run.glob("events.*.jsonl")):
        with open(f) as fh:
            for line in fh:
                line = line.strip()
                if line:
                    try:
                        evs.append(json.loads(line))
                    except json.JSONDecodeError:
                        pass  # torn last line of a live file
    evs.sort(key=lambda e: e["t0"])
    return evs


def lane_labels(evs):
    """Name each (process, thread) by the spans it carries."""
    names = defaultdict(set)
    for e in evs:
        if e["lane"] == "gpu":
            continue
        names[(e["proc"], e["pid"], e["tid"])].add(e["n"])
    labels = {}
    for key, ns in names.items():
        proc = key[0]
        if any(n.startswith("engine.schedule") for n in ns):
            lab = "Engine: main loop (scheduler + GPU launch)"
        elif any(n.startswith("engine.decode_request") for n in ns):
            lab = "Engine: input thread"
        elif any(n.startswith("engine.encode_send_output") for n in ns):
            lab = "Engine: output thread"
        elif any(n.startswith("api.json") or n.startswith("api.http") for n in ns):
            lab = "API server: event loop"
        elif any(n.startswith("mm.") for n in ns):
            lab = "API server: image preprocess thread"
        elif any(n.startswith("api.image") or n.startswith("api.base64") for n in ns):
            lab = "API server: media decode pool"
        else:
            lab = f"{proc}: worker thread"
        labels[key] = lab  # threads doing the same job share one lane
    return labels


LANE_ORDER = ["Client", "API server: event loop", "API server: media decode pool",
              "API server: image preprocess thread", "Engine: input thread",
              "Engine: main loop (scheduler + GPU launch)", "GPU",
              "Engine: output thread"]


def lane_rank(label: str):
    for i, pre in enumerate(LANE_ORDER):
        if label.startswith(pre):
            return (i, label)
    return (len(LANE_ORDER), label)


def analyze(run: Path):
    evs = load_events(run)
    client = json.loads((run / "client.json").read_text())
    reqs = [r for r in client["requests"] if r.get("t_first_token")]
    if not reqs:
        raise SystemExit("no completed requests in client.json")
    t0s = [e["t0"] for e in evs]
    labels = lane_labels(evs)

    out_reqs = []
    span_tot = defaultdict(lambda: defaultdict(float))  # name -> req idx -> ms
    span_cnt = defaultdict(lambda: defaultdict(int))
    span_calls = defaultdict(list)

    for ri, r in enumerate(reqs):
        w0, w1, tft = r["t_send"], r["t_done"], r["t_first_token"]
        lo = bisect.bisect_left(t0s, w0 - 200_000)
        hi = bisect.bisect_right(t0s, w1 + 2_000_000)
        win = evs[lo:hi]

        def first(name, after=w0 - 200_000, _win=win):
            for e in _win:
                if e["n"] == name and e["t0"] >= after:
                    return e
            return None

        recv = first("api.http_recv_body")
        parse = first("api.json_parse_validate")
        tmpl = first("api.chat_template")
        tok = first("api.tokenize")
        pfe = first("api.process_for_engine")
        addreq = first("engine.add_request")

        seg = {}
        cursor = w0

        def cut(key, t):
            nonlocal cursor
            if t is None:
                seg[key] = 0.0
                return
            seg[key] = max(0.0, (t - cursor) / 1e6)
            cursor = max(cursor, t)

        cut("net", recv and recv["t1"])
        cut("parse", parse and parse["t1"])
        cut("imgdec", tmpl and tmpl["t0"])
        cut("tmpl", tmpl and tmpl["t1"])
        cut("tok", tok and tok["t1"])
        mwait = first("api.await_media")
        cut("mediawait", mwait and mwait["t1"])
        cut("mmproc", pfe and pfe["t1"])
        cut("handoff", addreq and addreq["t1"])

        # Engine segment: from admit until the output carrying the first
        # visible token leaves the engine.
        e0 = cursor
        sends = [e for e in win if e["n"] == "engine.encode_send_output"
                 and e0 <= e["t1"] <= tft]
        e1 = sends[-1]["t1"] if sends else tft
        gpu = [e for e in win if e["lane"] == "gpu"]
        # With several GPU workers (tensor parallel) every rank records the
        # same phases; time them on one rank so they are not counted twice.
        gpu_pids = {e["pid"] for e in gpu}
        if len(gpu_pids) > 1:
            keep = min(gpu_pids)
            gpu = [e for e in gpu if e["pid"] == keep]
        pre = [e for e in gpu if e["t1"] > e0 and e["t0"] < e1]
        # Clip to the segment: with async scheduling the next step's forward
        # is already on the GPU when the first token leaves the engine.
        clip = lambda e: max(0, min(e["t1"], e1) - max(e["t0"], e0))
        dsum = lambda name, es: sum(clip(e) for e in es if e["n"] == name) / 1e6
        enc = dsum("gpu.vision_encoder", pre)
        emb = max(0.0, dsum("gpu.embed_merge", pre) - enc)
        fwd = dsum("gpu.llm_forward", pre) + emb
        smp = dsum("gpu.logits_sample", pre)
        eng_total = max(0.0, (e1 - e0) / 1e6)
        seg["gpu_enc"], seg["gpu_fwd"], seg["gpu_smp"] = enc, fwd, smp
        seg["eng_cpu"] = max(0.0, eng_total - enc - fwd - smp)
        cursor = max(cursor, e1)
        cut("out", tft)

        pre_fwd = [e for e in pre if e["n"] == "gpu.llm_forward" and e["t1"] <= e1]
        prefill_tok = sum(e.get("m", {}).get("ntok", 0) for e in pre_fwd)
        enc_ev = [e for e in pre if e["n"] == "gpu.vision_encoder"]

        # Decode phase.
        dec = [e for e in gpu if e["t0"] >= e1]
        dfwd = [(e["t1"] - e["t0"]) / 1e6 for e in dec if e["n"] == "gpu.llm_forward"]
        dsmp = [(e["t1"] - e["t0"]) / 1e6 for e in dec if e["n"] == "gpu.logits_sample"]
        demb = [(e["t1"] - e["t0"]) / 1e6 for e in dec if e["n"] == "gpu.embed_merge"]
        ddraft = [(e["t1"] - e["t0"]) / 1e6 for e in dec if e["n"] == "gpu.drafter"]
        # Tokens verified per forward (>1 under speculative decoding).
        dq = [e.get("m", {}).get("ntok", 1) for e in dec if e["n"] == "gpu.llm_forward"]
        tt = r["token_times"]
        itl = [(b - a) / 1e6 for a, b in zip(tt, tt[1:])]
        usage = r.get("usage") or {}
        ntok = usage.get("completion_tokens") or len(tt)
        dec_ms = (tt[-1] - tt[0]) / 1e6 if len(tt) > 1 else None
        # One engine step per period, whatever the number of tokens per chunk.
        period = dec_ms / len(dfwd) if dec_ms and dfwd else med(itl)
        decode = {
            "period": period,
            "gpu_fwd": med(dfwd),
            "gpu_smp": med(dsmp),
            "gpu_emb": med(demb),
            "gpu_draft": med(ddraft) if ddraft else 0.0,
            "steps": len(dfwd),
            # Output tokens per engine step: 1 without speculation; with it,
            # 1 + accepted draft tokens.
            "tok_per_step": (ntok - 1) / len(dfwd) if dfwd and ntok > 1 else None,
            "verify_len": med(dq),
            "tps": (ntok - 1) / (dec_ms / 1e3) if dec_ms and ntok > 1 else None,
            "itl_med": med(itl),
            "itl_p90": pct(itl, 0.9),
        }
        if period is not None:
            decode["idle"] = max(0.0, period - sum(decode[k] or 0 for k in
                                                   ("gpu_fwd", "gpu_smp", "gpu_emb", "gpu_draft")))

        # Timeline events for this request.
        tl = [
            ["client.build_payload", "Client", (r["t_build0"] - w0) / 1e6,
             (w0 - r["t_build0"]) / 1e6, {"bytes": r["payload_bytes"]}],
            ["client.wait_first_token", "Client", 0.0, (tft - w0) / 1e6, {}],
            ["client.receive_stream", "Client", (tft - w0) / 1e6, (w1 - tft) / 1e6,
             {"tokens": ntok}],
        ]
        for e in win:
            lane = "GPU" if e["lane"] == "gpu" else labels[(e["proc"], e["pid"], e["tid"])]
            d = (e["t1"] - e["t0"]) / 1e6
            tl.append([e["n"], lane, (e["t0"] - w0) / 1e6, d, e.get("m", {})])
            if w0 <= e["t0"] <= w1:
                span_tot[e["n"]][ri] += d
                span_cnt[e["n"]][ri] += 1
                span_calls[e["n"]].append(d)

        out_reqs.append({
            "turn": r["turn"],
            "rid": r.get("rid"),
            "ttft": (tft - w0) / 1e6,
            "total": (w1 - w0) / 1e6,
            "seg": seg,
            "decode": decode,
            "n_images": r["n_images"],
            "payload_mb": r["payload_bytes"] / 1e6,
            "prompt_tokens": usage.get("prompt_tokens"),
            "completion_tokens": ntok,
            "prefill_tokens": prefill_tok,
            "prefill_steps": len(pre_fwd),
            "prefill_modes": sorted({e.get("m", {}).get("cg", "?") for e in pre_fwd}),
            "images_encoded": sum(e.get("m", {}).get("nitems", 0) for e in enc_ev),
            "vision_tokens": sum(e.get("m", {}).get("ntok", 0) for e in enc_ev),
            "reply": r.get("reply", ""),
            "t_first_ms": (tft - w0) / 1e6,
            "events": tl,
        })

    n = len(out_reqs)
    spans = []
    for name in span_tot:
        tot = [span_tot[name].get(i, 0.0) for i in range(n)]
        cnt = [span_cnt[name].get(i, 0) for i in range(n)]
        spans.append({
            "name": name,
            "group": span_group(name),
            "lane": "GPU" if name.startswith("gpu.") and not name.endswith(".launch") else "CPU",
            "calls": med(cnt),
            "per_call": med(span_calls[name]),
            "per_call_p90": pct(span_calls[name], 0.9),
            "total": med(tot),
            "total_p90": pct(tot, 0.9),
        })
    spans.sort(key=lambda s: -(s["total"] or 0))

    lanes = sorted({ev[1] for r in out_reqs for ev in r["events"]}, key=lane_rank)
    return {
        "run": run.name,
        "args": client.get("args", {}),
        "wall_time": client.get("wall_time"),
        "ttft_stages": [{"key": k, "label": l, "group": g} for k, l, g in TTFT_STAGES],
        "decode_stages": [{"key": k, "label": l, "group": g} for k, l, g in DECODE_STAGES],
        "groups": GROUPS,
        "lanes": lanes,
        "requests": out_reqs,
        "spans": spans,
        "n_events": len(evs),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("run", help="profile run directory")
    ap.add_argument("-o", "--out", default=None)
    args = ap.parse_args()
    run = Path(args.run).resolve()
    data = analyze(run)
    html = (HERE / "dashboard_template.html").read_text()
    payload = json.dumps(data, separators=(",", ":")).replace("</", "<\\/")
    html = html.replace("/*__DATA__*/null", payload)
    out = Path(args.out) if args.out else run / "dashboard.html"
    out.write_text(html)
    rs = data["requests"]
    print(f"{len(rs)} requests, {data['n_events']} events")
    print(f"TTFT median {med([r['ttft'] for r in rs]):.1f} ms, "
          f"p90 {pct([r['ttft'] for r in rs], 0.9):.1f} ms")
    tps = med([r["decode"]["tps"] for r in rs])
    if tps:
        tpstep = med([r["decode"]["tok_per_step"] for r in rs]) or 0
        period = med([r["decode"]["period"] for r in rs]) or 0
        print(f"decode median {tps:.1f} tok/s, {period:.2f} ms/step, "
              f"{tpstep:.2f} tokens/step")
    print(f"wrote {out.resolve()}")


if __name__ == "__main__":
    main()
