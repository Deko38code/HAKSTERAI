#!/usr/bin/env python3
"""Compare two cua_replay runs step by step at the level that matters: the
tool call the agent would execute.

    python compare_actions.py runs/real_base runs/real_x

Per step: exact text match, same parsed tool call (action + all parameters),
or same action type with coordinates within --tol (1000x1000 space).
Replies stored before full-reply logging are truncated and may parse as
incomplete; rerun the reference if so.
"""
import argparse
import json
import re
from pathlib import Path


def parse(reply: str):
    m = re.search(r"<function=(\w+)>(.*?)</function>", reply, re.S)
    if not m:
        return None
    params = {k: v.strip() for k, v in re.findall(r"<parameter=(\w+)>\s*(.*?)\s*</parameter>", m.group(2), re.S)}
    return m.group(1), params


def close(a, b, tol):
    if a is None or b is None or a[0] != b[0] or a[1].get("action") != b[1].get("action"):
        return False
    for k in set(a[1]) | set(b[1]):
        x, y = a[1].get(k), b[1].get(k)
        if x == y:
            continue
        try:
            xs, ys = json.loads(x), json.loads(y)
            if not (isinstance(xs, list) and isinstance(ys, list) and len(xs) == len(ys)
                    and all(abs(p - q) <= tol for p, q in zip(xs, ys))):
                return False
        except Exception:
            return False
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ref")
    ap.add_argument("run")
    ap.add_argument("--tol", type=float, default=10)
    ap.add_argument("-v", action="store_true")
    a = ap.parse_args()
    ref = {r["turn"]: r["reply"] for r in json.loads((Path(a.ref) / "client.json").read_text())["requests"]}
    run = {r["turn"]: r["reply"] for r in json.loads((Path(a.run) / "client.json").read_text())["requests"]}
    steps = sorted(set(ref) & set(run))
    text = call = near = 0
    for s in steps:
        pr, pq = parse(ref[s]), parse(run[s])
        t, c, n = ref[s] == run[s], pr is not None and pr == pq, close(pr, pq, a.tol)
        text += t; call += c; near += n
        if a.v and not c:
            print(f"step {s}: {'near' if n else 'DIFFERENT'}\n   ref: {pr}\n   run: {pq}")
    print(f"{len(steps)} steps: identical text {text}, identical tool call {call}, "
          f"same action within {a.tol:g} px {near}")


if __name__ == "__main__":
    main()
