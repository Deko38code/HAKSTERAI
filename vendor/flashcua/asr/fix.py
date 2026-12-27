"""The alignments name words outside the aligner's dictionary '<unk>'; the transcript has them. Repairs the word lists and the training targets in place."""
import glob, json, os
from concurrent.futures import ProcessPoolExecutor
import numpy as np
from tokenizers import Tokenizer


def words(meta):
    n = miss = 0
    for m in meta:
        t = m["text"].split(); k = [i for i, w in enumerate(m["words"]) if w[0].strip()]
        for j, i in enumerate(k):
            if "unk" in m["words"][i][0] and "<" in m["words"][i][0]:
                if len(t) == len(k): m["words"][i][0] = t[j].lower(); n += 1
                else: miss += 1
    return n, miss


def shard(f):
    T = Tokenizer.from_file("/v/nemotron-speech-streaming-en-0.6b/tokenizer.json"); me = json.load(open(f)); n, miss = words(me); g = f.replace("/train/", "/targets/").replace(".json", ".npz"); t = np.load(g); off = [0]; out = [[], [], [], []]
    for i, m in enumerate(me):
        a, b = t["off"][i], t["off"][i + 1]; at = {round(w[1], 2): w[0] for w in m["words"]}; X = [], [], [], []
        for k, s, e, p in zip(t["tok"][a:b], t["start"][a:b], t["end"][a:b], t["punct"][a:b]):
            if k == 0:
                w = at.get(round(float(s), 2), "<unk>")
                if "<" in w: X = None; break
                for q in T.encode(w, add_special_tokens=False).ids: [x.append(v) for x, v in zip(X, (q, s, e, False))]
            else: [x.append(v) for x, v in zip(X, (k, s, e, p))]
        if X: [o.extend(x) for o, x in zip(out, X)]
        off.append(len(out[0]))
    json.dump(me, open(f, "w")); np.savez(g, off=np.array(off, np.int32), tok=np.array(out[0], np.int16), start=np.array(out[1], np.float32), end=np.array(out[2], np.float32), punct=np.array(out[3], bool)); return n, miss, int((np.array(out[0]) == 0).sum())


if __name__ == "__main__":
    for s in ("test_clean", "test_other"): f = f"/v/ls/{s}.json"; me = json.load(open(f)); print(s, words(me)); json.dump(me, open(f, "w")); json.dump(me, open(f"/out/{s}.json", "w"))
    with ProcessPoolExecutor(8) as p: r = list(p.map(shard, sorted(glob.glob("/v/ls/train/*.json"))))
    print("repaired, left, unknown tokens now:", [sum(x[i] for x in r) for i in range(3)])
