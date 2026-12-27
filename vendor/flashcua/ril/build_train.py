#!/usr/bin/env python3
"""Training sequences for the MTP head from the RIL SFT dataset, in the no-think format the checkpoint was trained on.

One sequence is the longest prompt before each screenshot fold of an episode (and the episode's last turn) with its
recorded reply, so that as many replies as possible follow a live screenshot. Tasks of the benchmark's three episodes
are held out. Writes <out>/seqs.jsonl (text with an image placeholder, image names) and <out>/images-XX.tar.

    python build_train.py <out dir> [--max-seqs 1600] [--val 24]
"""
import argparse, json, os, random, re, tarfile
from tokenizers import Tokenizer

D = os.environ.get("RIL_DATA_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "data"))
THINK = re.compile(r"(<\|im_start\|>assistant\n<think>\n)(.*?)(\n</think>\n\n)", re.S)
GEN = "<|im_start|>assistant\n<think>\n"
PAD = "<|image_pad|>"

ap = argparse.ArgumentParser()
ap.add_argument("out"); ap.add_argument("--max-seqs", type=int, default=1600); ap.add_argument("--val", type=int, default=24)
a = ap.parse_args()
os.makedirs(a.out, exist_ok=True)
tok = Tokenizer.from_file(D + "/processor/tokenizer.json")
dec = lambda ids: tok.decode(ids, skip_special_tokens=False)
bench = json.load(open(os.path.dirname(os.path.abspath(__file__)) + "/workload/workload.json"))
held = {e["task"] for e in bench["episodes"]}
eps = [e for e in json.load(open(D + "/dataset-ctx48k/episodes.json")) if e["task"] not in held]
random.Random(0).shuffle(eps)
val_tasks, seqs = set(), []
for e in eps:
    if len(seqs) >= a.max_seqs + a.val * 3: break
    rows = [json.load(open(r)) for r in e["turns"]]
    n = [sum(c["type"] == "image" for c in r["prompt"]) for r in rows]
    pick = [i for i in range(len(rows)) if i + 1 == len(rows) or n[i + 1] <= n[i]]
    for i in pick:
        r = rows[i]
        if n[i] < 4: continue
        text = "".join(dec(c["tokens"]) if c["type"] == "text" else PAD for c in r["prompt"])
        assert text.endswith(GEN), text[-60:]
        body = THINK.sub(lambda m: m.group(1) + m.group(3), text[: -len(GEN)])
        target = dec(r["tokens"])
        final = target.split("</think>\n\n", 1)[1] if "</think>\n\n" in target else target
        final = final.replace("<|im_end|>", "")
        seqs.append({"task": e["task"], "turn": r["turn_index"], "text": body + "<|im_start|>assistant\n<think>\n\n</think>\n\n" + final + "<|im_end|>",
                     "images": [c["path"] for c in r["prompt"] if c["type"] == "image"]})
tasks = sorted({s["task"] for s in seqs}); random.Random(1).shuffle(tasks)
val = []
while len(val) < a.val: t = tasks.pop(); val += [s for s in seqs if s["task"] == t]; val_tasks.add(t)
val = val[: a.val]; train = [s for s in seqs if s["task"] not in val_tasks]
random.Random(2).shuffle(train); train = train[: a.max_seqs]
names = {}
for s in train + val:
    s["images"] = [names.setdefault(p, f"{len(names):06d}.png") for p in s["images"]]
with open(a.out + "/seqs.jsonl", "w") as f:
    for split, S in (("val", val), ("train", train)):
        for s in S: f.write(json.dumps({"split": split, **s}) + "\n")
items, per = list(names.items()), 2500
size = 0
for k in range(0, len(items), per):
    with tarfile.open(f"{a.out}/images-{k // per:02d}.tar", "w") as t:
        for p, name in items[k:k + per]: t.add(p, arcname=name); size += os.path.getsize(p)
imgs = [len(s["images"]) for s in train]
print(f"train {len(train)} sequences from {len({s['task'] for s in train})} tasks, val {len(val)} from {len(val_tasks)} tasks; "
      f"{len(items)} screenshots {size / 1e9:.2f} GB; images per sequence median {sorted(imgs)[len(imgs) // 2]}, max {max(imgs)}")
print("assistant turns per sequence (all):", sum(s["text"].count("<|im_start|>assistant\n") for s in train) / len(train))
print("held-out benchmark tasks:", sorted(held))
