#!/usr/bin/env python3
"""One table for every run of the kit: time to first token, time to a complete action, decode speed, the four
parts (processing, vision encoder, prefilling, decoding), and whether the tool calls match the stock run."""
import json
import statistics as st
import sys
from pathlib import Path

work = Path(sys.argv[1])
sys.path.insert(0, str(work / "vllm" / "rt_bench"))
import build_dashboard as b  # noqa: E402
import compare_actions as ca  # noqa: E402

ORDER = ["real_base", "real_ours", "real_ours_l40s", "real_ours_mtp6", "real_ours_l40s_mtp6", "real_ours_mtp4", "real_ours_mtp8",
         "real4_ours", "real4_ours_mtp6", "real4_ours_mtp8"]
GPU_KEYS = {"gpu_enc", "gpu_fwd", "gpu_smp"}
runs = {}
for name in ORDER:
    d = work / "runs" / name
    if (d / "client.json").exists():
        try:
            runs[name] = b.analyze(d)
        except BaseException as e:  # noqa: BLE001
            print(f"{name}: could not analyze ({e!r})")

med = lambda xs: st.median([x for x in xs if x is not None]) if any(x is not None for x in xs) else float("nan")
if (work / "results" / "gpu.txt").exists():
    print("GPU:", (work / "results" / "gpu.txt").read_text().strip())
a = work / "results" / "stage_a.log"
if a.exists():
    lines = [l for l in a.read_text().splitlines() if "GB/s" in l]
    best = lambda key: min((float(l.split()[-4]) for l in lines if key in l), default=None)
    gbs = lambda key: max((float(l.split()[-2]) for l in lines if key in l), default=None)
    print(f"streaming ceiling (read-only walk): {gbs('read-only walk')} GB/s; megakernel walk: {gbs('megakernel walk')} GB/s "
          f"({best('megakernel walk')} ms); torch CUDA graph, 1 row: "
          f"{next((l.split()[-4] for l in lines if 'rows 1  torch CUDA graph' in l), '?')} ms, 8 rows: "
          f"{next((l.split()[-4] for l in lines if 'rows 8  torch CUDA graph' in l), '?')} ms")
print()
hdr = f"{'':34s}" + "".join(f"{n.replace('real4_', '4bit_').replace('real_', '').replace('ours_', ''):>14s}" for n in runs)
print(hdr)


def row(label, f, fmt="{:14.1f}"):
    print(f"{label:34s}" + "".join(fmt.format(f(d["requests"])) for d in runs.values()))


seg = lambda R, keys: med([sum(r["seg"].get(k, 0) for k in keys) for r in R])
all_keys = [s["key"] for d in runs.values() for s in d["ttft_stages"]]
cpu_keys = [k for k in dict.fromkeys(all_keys) if k not in GPU_KEYS]
row("processing (ms)", lambda R: seg(R, cpu_keys))
row("vision encoder (ms)", lambda R: seg(R, ["gpu_enc"]))
row("prefilling (ms)", lambda R: seg(R, ["gpu_fwd", "gpu_smp"]))
row("decoding (tokens/s)", lambda R: med([r["decode"]["tps"] for r in R]))
row("  tokens per step", lambda R: med([r["decode"].get("tok_per_step") for r in R]), "{:14.2f}")
row("  ms per step", lambda R: med([r["decode"]["period"] for r in R]), "{:14.2f}")
row("time to first token (ms)", lambda R: med([r["ttft"] for r in R]))
row("time per action (ms)", lambda R: med([r["total"] for r in R]))
row("fold steps, first token (ms)", lambda R: med([r["ttft"] for r in R if r["turn"] in (20, 30)]))
row("tokens prefilled per step", lambda R: med([r["prefill_tokens"] for r in R]))
row("prefill steps", lambda R: med([r["prefill_steps"] for r in R]))
print(f"{'prefill graph modes':34s}" + "".join(
    f"{'/'.join(sorted({m[:4] for r in d['requests'] for m in r['prefill_modes']})):>14s}" for d in runs.values()))


def match(ref, run):
    A = {r["turn"]: r["reply"] for r in json.loads((work / "runs" / ref / "client.json").read_text())["requests"]}
    B = {r["turn"]: r["reply"] for r in json.loads((work / "runs" / run / "client.json").read_text())["requests"]}
    steps = sorted(set(A) & set(B))
    same = sum(ca.parse(A[s]) is not None and ca.parse(A[s]) == ca.parse(B[s]) for s in steps)
    return f"{same}/{len(steps)}"


print()
for ref in ("real_base", "real_ours"):
    if ref in runs:
        print(f"{'same tool call as ' + ref.replace('real_', ''):34s}" + "".join(
            f"{(match(ref, n) if n != ref else '-'):>14s}" for n in runs))

print()
import re
for n in runs:
    log = work / "runs" / n / "server.log"
    if not log.exists():
        continue
    t = log.read_text(errors="replace")
    picks = sorted(set(re.findall(r"Using ([A-Z_0-9]+(?: attention)? backend|[A-Za-z_0-9]+ for MMEncoderAttention)", t)))
    fa = sorted(set(re.findall(r"[Ff]lash[ _-]?[Aa]ttention[ -]?(?:version )?(\d)", t)))
    gdn = sorted(set(re.findall(r"(?i)gdn[^\n]{0,40}?(triton|flashinfer|cutedsl|cuda)", t)))
    print(f"{n}: {picks} FA{fa} GDN{gdn}")
