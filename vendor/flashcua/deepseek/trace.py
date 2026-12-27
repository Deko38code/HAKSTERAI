"""Report GPU spans from PyTorch traces. Run python trace.py <trace files>.

Groups are estimated from gaps between GPU events. Kernel duration sums can
exceed the busy time when streams overlap. Busy time is the interval union.
"""
import json, sys


def summarize(path):
    """A torch profiler trace -> per request: GPU busy time, its steps, kernels by kind; the busiest kernels."""
    import gzip
    path = str(path)
    with (gzip.open if path.endswith(".gz") else open)(path, "rt") as source:
        d = json.load(source)
    ev = d["traceEvents"] if isinstance(d, dict) else d
    k = sorted([e for e in ev if e.get("cat") in ("kernel", "gpu_memcpy", "gpu_memset") and "dur" in e], key=lambda e: e["ts"])
    if not k: return f"{path}: no kernels"
    kinds = (("allreduce", ("allreduce", "all_reduce", "nccl", "lamport", "mnnvl", "oneshot", "twoshot")), ("moe", ("moe", "expert", "bmm", "trtllm", "grouped", "routing", "topk")),
             ("attention", ("attn", "flash", "fmha", "fa4", "kv_cache", "rel_")), ("gemm", ("gemm", "cutlass", "nvjet", "matmul", "linear", "cublas", "sm100", "sm90")),
             ("memcpy", ("memcpy", "memset")), ("norm/act", ("norm", "silu", "gelu", "act", "rms")))
    kind = lambda n: next((c for c, ws in kinds if any(w in n.lower() for w in ws)), "other")
    def split(es, gap):
        groups, end = [], None
        for e in es:
            if end is None or e["ts"] - end > gap:
                groups.append([])
                end = e["ts"]
            groups[-1].append(e)
            end = max(end, e["ts"] + e["dur"])
        return groups

    def span_ms(es):
        return (max(e["ts"] + e["dur"] for e in es) - es[0]["ts"]) / 1e3

    def busy(es):
        t, end = 0.0, -1e30
        for e in es:
            s, f = e["ts"], e["ts"] + e["dur"]
            if f > end: t += f - max(s, end); end = f
        return t
    lines = [path.split("/")[-1], "Estimated groups use idle gaps >30 ms (requests) and >0.3 ms (steps)."]
    for r, g in enumerate(split(k, 30000)):                                          # requests: >30 ms apart
        by = {}
        for e in g: by[kind(e["name"])] = by.get(kind(e["name"]), 0) + e["dur"]
        steps = split(g, 300)                                                         # steps: >0.3 ms of idle GPU between them
        lines.append(f" request {r}: GPU from first to last kernel {span_ms(g):.1f} ms, busy {busy(g) / 1e3:.1f} ms, events {len(g)}. Summed durations by kind (ms): " + ", ".join(f"{c} {v / 1e3:.1f}" for c, v in sorted(by.items(), key=lambda x: -x[1])))
        lines.append("   steps (start offset, span, busy, kernels): " + "; ".join(f"+{(s[0]['ts'] - g[0]['ts']) / 1e3:.1f} {span_ms(s):.1f}/{busy(s) / 1e3:.1f} ms n={len(s)}" for s in steps[:40]))
    tot = {}
    for e in k: n = e["name"][:90]; c, t = tot.get(n, (0, 0)); tot[n] = (c + 1, t + e["dur"])
    lines.append(" busiest kernels (ms, count): " + " | ".join(f"{t / 1e3:.1f} {c}x {n}" for n, (c, t) in sorted(tot.items(), key=lambda x: -x[1][1])[:25]))
    ann = {}
    for e in ev:
        if e.get("cat") == "user_annotation" and "dur" in e: c, t = ann.get(e["name"][:60], (0, 0)); ann[e["name"][:60]] = (c + 1, t + e["dur"])
    lines.append(" CPU annotations (ms, count): " + " | ".join(f"{t / 1e3:.1f} {c}x {n}" for n, (c, t) in sorted(ann.items(), key=lambda x: -x[1][1])[:25]))
    return "\n".join(lines)


if __name__ == "__main__":
    for f in sys.argv[1:]: print(summarize(f))
