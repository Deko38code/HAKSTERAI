#!/usr/bin/env python3
"""One table for the RIL runs in ril/out/runs: decode speed, time to first token, time per action, the four parts, and
whether the RIL program each step produced is the same as the plain run's and as the recorded one.

    python ril/summary.py [run names...]
"""
import json
import re
import statistics as st
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "kit" / "rt_bench"))
RUNS = HERE / "out" / "runs"
GPU_KEYS = {"gpu_enc", "gpu_fwd", "gpu_smp"}
FRAME = re.compile(r"«(.*?)»", re.S)


def program(reply: str):
    """The reply's RIL program as a list of (event, arguments); None without a frame."""
    m = FRAME.findall(reply or "")
    if not m:
        return None
    events, cur, quoted, esc = [], "", False, False
    for ch in m[-1]:
        if esc:
            cur += ch; esc = False
        elif ch == "\\" and quoted:
            cur += ch; esc = True
        elif ch == '"':
            cur += ch; quoted = not quoted
        elif ch == ">" and not quoted:
            events.append(cur); cur = ""
        else:
            cur += ch
    events.append(cur)
    out = []
    for e in events:
        name, _, a = e.strip().partition("!")
        out.append((name, a))
    return out


def close(a, b, tol=5):
    """Same events; integer arguments (coordinates on RIL's 0..1000 grid) within tol."""
    if a is None or b is None or len(a) != len(b):
        return False
    for (n1, a1), (n2, a2) in zip(a, b):
        if n1 != n2:
            return False
        if a1 == a2:
            continue
        x, y = a1.split(","), a2.split(",")
        if len(x) != len(y) or not all(re.fullmatch(r"-?\d+", v.strip()) for v in x + y):
            return False
        if any(abs(int(p) - int(q)) > tol for p, q in zip(x, y)):
            return False
    return True


def load(name):
    return json.loads((RUNS / name / "client.json").read_text())


def main():
    names = sys.argv[1:] or sorted(p.name for p in RUNS.iterdir() if (p / "client.json").exists())
    ref = next((n for n in ("ril_ours", "ril_base") if (RUNS / n / "client.json").exists()), None)
    refp = {r["turn"]: program(r["reply"]) for r in load(ref)["requests"]} if ref else {}
    med = lambda xs: st.median(xs) if xs else float("nan")
    print(f"{'run':20s} {'tok/s':>7s} {'tok/step':>8s} {'ttft':>6s} {'action':>7s} {'out':>5s} {'proc':>6s} {'enc':>6s} {'prefill':>7s} "
          f"{'frame':>7s} {'=plain':>7s} {'~plain':>7s} {'=rec':>6s} {'~rec':>6s}")
    for n in names:
        c = load(n)
        R = [r for r in c["requests"] if r.get("t_first_token")]
        tps = [((r["usage"] or {}).get("completion_tokens", 0) - 1) / ((r["token_times"][-1] - r["t_first_token"]) / 1e9)
               for r in R if len(r["token_times"]) > 1 and r["token_times"][-1] > r["t_first_token"]]
        ttft = [(r["t_first_token"] - r["t_send"]) / 1e6 for r in R]
        act = [(r["t_done"] - r["t_send"]) / 1e6 for r in R]
        outt = [(r["usage"] or {}).get("completion_tokens", 0) for r in R]
        proc = enc = pre = tstep = float("nan")
        try:
            import build_dashboard as b
            a = b.analyze(RUNS / n)
            keys = [s["key"] for s in a["ttft_stages"]]
            cpu = [k for k in dict.fromkeys(keys) if k not in GPU_KEYS]
            seg = lambda ks: med([sum(r["seg"].get(k, 0) for k in ks) for r in a["requests"]])
            proc, enc, pre = seg(cpu), seg(["gpu_enc"]), seg(["gpu_fwd", "gpu_smp"])
            ts = [r["decode"].get("tok_per_step") for r in a["requests"] if r["decode"].get("tok_per_step")]
            tstep = med(ts)
            tps_a = med([r["decode"]["tps"] for r in a["requests"] if r["decode"].get("tps")])
        except BaseException as ex:  # noqa: BLE001
            tps_a = None
        P = {r["turn"]: program(r["reply"]) for r in R}
        rec = {r["turn"]: program("«" + "".join(FRAME.findall(r["recorded_reply"])[-1:]) + "»") for r in R}
        framed = sum(p is not None for p in P.values())
        same = sum(P[t] is not None and P[t] == refp.get(t) for t in P)
        near = sum(close(P[t], refp.get(t)) for t in P)
        srec = sum(P[t] is not None and P[t] == rec[t] for t in P)
        nrec = sum(close(P[t], rec[t]) for t in P)
        N = len(P)
        print(f"{n:20s} {(tps_a or med(tps)):7.0f} {tstep:8.2f} {med(ttft):6.0f} {med(act):7.0f} {med(outt):5.0f} {proc:6.1f} {enc:6.1f} {pre:7.1f} "
              f"{framed:3d}/{N:<3d} {('-' if n == ref else f'{same}/{N}'):>7s} {('-' if n == ref else f'{near}/{N}'):>7s} "
              f"{srec:3d}/{N:<3d}{nrec:3d}/{N:<3d}")
        if c.get("scores"):
            s = c["scores"]
            tok = sum(x["tokens"] for x in s)
            print(f"{'':20s} loss on the recorded replies ({len(s)} steps, {tok} tokens): "
                  f"{sum(x['nll'] * x['tokens'] for x in s) / tok:.3f} nats/token; recorded token is the top choice on "
                  f"{sum(x['top1'] * x['tokens'] for x in s) / tok:.0%}")


if __name__ == "__main__":
    main()
