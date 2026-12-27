"""A run of the 120 recorded steps against the stored baseline."""
import json
import re
import statistics as st
import sys
from pathlib import Path


def numbers(run) -> dict:
    R = json.loads((Path(run) / "client.json").read_text())["requests"]
    act = sorted((r["t_done"] - r["t_send"]) / 1e6 for r in R)
    first = [(r["t_first_token"] - r["t_send"]) / 1e6 for r in R if r["t_first_token"]]
    tps = [(r["usage"]["completion_tokens"] - 1) / ((r["token_times"][-1] - r["t_first_token"]) / 1e9) for r in R if len(r["token_times"]) > 1]
    valid = [r for r in R if re.search(r"«.*»", r["reply"], re.S) and r["usage"]["completion_tokens"] <= 250]
    return {"steps": len(R), "action_median_ms": round(st.median(act), 1), "action_mean_ms": round(st.mean(act), 1),
            "action_p90_ms": round(act[int(0.9 * len(act))], 1), "first_token_median_ms": round(st.median(first), 1),
            "decode_tok_s": round(st.median(tps)), "replies_with_a_program": len(valid)}


def compare(run, baseline) -> str:
    now, base = numbers(run), json.loads(Path(baseline).read_text())["median_of_servers"]
    rows = [f"{'':26s}{'now':>9s}{'v0':>9s}"] + [f"{k:26s}{now[k]:9g}{base[k]:9g}" for k in base]
    if now["replies_with_a_program"] < now["steps"]:
        rows.append("WARNING: some replies have no valid program; do not use this server's numbers")
    return "\n".join(rows)


if __name__ == "__main__":
    print(json.dumps(numbers(sys.argv[1]), indent=1))
