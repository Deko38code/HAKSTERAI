#!/usr/bin/env python3
"""Build a replay workload for the RIL no-think model from the recorded 27B RIL episodes.

Each step is the exact prompt the SFT dataset has for that turn (system prompt, folded history, screenshots), with
every assistant turn's reasoning replaced by an empty think block, as the no-think checkpoint was trained:
    <|im_start|>assistant\n<think>\n\n</think>\n\nAction: ...\n\n«...»<|im_end|>
The prompt is kept as text segments and image references, so a client can send it without a chat template
re-rendering it.

    python build_workload.py <out dir> [--episodes 3] [--turns 40]
"""
import argparse
import json
import os
import re
import shutil

from transformers import AutoTokenizer

D = os.environ.get("RIL_DATA_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "data"))
IMG = "\x00IMG\x00"
THINK = re.compile(r"(<\|im_start\|>assistant\n<think>\n)(.*?)(\n</think>\n\n)", re.S)
EMPTY = "<|im_start|>assistant\n<think>\n\n</think>\n\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--episodes", type=int, default=3)
    ap.add_argument("--turns", type=int, default=40)
    args = ap.parse_args()
    tok = AutoTokenizer.from_pretrained(D + "/processor")
    eps = json.load(open(D + "/dataset-ctx48k/episodes.json"))
    picked, envs = [], set()
    for e in sorted(eps, key=lambda e: e["source_sha256"]):
        env = e["task"].split("/")[0]
        rows = e["turns"]
        idx = [int(os.path.basename(r)[5:9]) for r in rows]
        if (env in envs or not e.get("whole_episode_clean") or e.get("source_parse_errors") or e.get("excluded_target_turns")
                or len(rows) < args.turns or idx[: args.turns] != list(range(args.turns))):
            continue
        picked.append(e); envs.add(env)
        if len(picked) == args.episodes:
            break
    os.makedirs(args.out, exist_ok=True)
    work = {"format": "ril-nothink", "source": "dataset-ctx48k", "episodes": []}
    canon_bad = n_rows = stripped = unstripped = 0
    for k, e in enumerate(picked):
        os.makedirs(f"{args.out}/ep{k}", exist_ok=True)
        frames, steps = {}, []
        for r in e["turns"][: args.turns]:
            row = json.load(open(r))
            n_rows += 1
            parts, imgs = [], []
            for c in row["prompt"]:
                if c["type"] == "text":
                    text = tok.decode(c["tokens"])
                    canon_bad += tok.encode(text, add_special_tokens=False) != c["tokens"]
                    parts.append(text)
                else:
                    assert c["type"] == "image" and c["expected_tokens"] == 2040, c
                    if c["path"] not in frames:
                        name = f"ep{k}/{os.path.basename(c['path'])}"
                        shutil.copyfile(c["path"], f"{args.out}/{name}")
                        frames[c["path"]] = (len(frames), name)
                    imgs.append(frames[c["path"]][0])
                    parts.append(IMG)
            full = "".join(parts)
            gen = "<|im_start|>assistant\n<think>\n"
            assert full.endswith(gen), repr(full[-80:])
            body, n = THINK.subn(lambda m: m.group(1) + m.group(3), full[: -len(gen)])
            stripped += n
            unstripped += body.count("<|im_start|>assistant\n") - n
            prompt = body + EMPTY
            segs, it = [], iter(imgs)
            for j, t in enumerate(prompt.split(IMG)):
                if j:
                    segs.append(["i", next(it)])
                if t:
                    segs.append(["t", t])
            target = tok.decode(row["tokens"])
            final = target.split("</think>\n\n", 1)[1] if "</think>\n\n" in target else target
            steps.append({"turn": row["turn_index"], "segments": segs, "recorded_final": final.replace("<|im_end|>", ""),
                          "recorded_actions": row["compiled"]["actions"], "screen_size": row["screen_size"]})
        work["episodes"].append({"task": e["task"], "instruction": e["instruction"], "source": os.path.basename(os.path.normpath(e["directory"])),
                                 "frames": [n for _, n in sorted(frames.values())], "steps": steps})
        print(f"ep{k}: {e['task']}  {len(steps)} steps, {len(frames)} screenshots, last prompt "
              f"{sum(len(tok.encode(s[1], add_special_tokens=False)) for s in steps[-1]['segments'] if s[0] == 't')} text tokens + "
              f"{sum(s[0] == 'i' for s in steps[-1]['segments'])} images")
    json.dump(work, open(f"{args.out}/workload.json", "w"))
    print(f"rows {n_rows}; text chunks whose tokens are not the canonical encoding of their text: {canon_bad}; "
          f"assistant turns emptied: {stripped}, left as recorded (no closed think block): {unstripped}")
    s = work["episodes"][0]["steps"][2]
    print("--- step 2 of ep0, tail of the prompt:\n" + "".join(x[1] if x[0] == "t" else "[IMAGE]" for x in s["segments"])[-420:])
    print("--- its recorded reply:", repr(s["recorded_final"]), s["recorded_actions"])


if __name__ == "__main__":
    main()
