"""Targets for speech without word times (/v/mix/*.npy, .json): the original model's transcript, corrected to the reference where that is trustworthy, with times from align.py.
/v/mix/targets/<shard>.npz as teach.py writes them. Also the test sets in /v/test -> /v/ls/<set>.json with word times of their reference text."""
import glob, json, os, queue, shutil, sys, threading, time
import numpy as np, torch
from rapidfuzz.distance import Levenshtein
from align import Aligner
from feat import Mel
from teach import BL, D, MD, PIECE, TK, clean
from transformers import NemotronAsrStreamingForRNNT
SH = (-0.073, 0.120, -0.070); A = Aligner(SH); words = lambda t: [w for w in t.split() if clean(w)]
for f in sorted(glob.glob("/v/test/*.json")):
    s = os.path.basename(f)[:-5]; me = json.load(open(f)); au = np.load(f.replace(".json", ".npy")); me = [m for m in me if len(words(m["text"])) >= 3]; order = sorted(range(len(me)), key=lambda i: me[i]["n"]); sc = np.zeros(len(me))
    for i in range(0, len(order), 24):
        g = [me[k] for k in order[i: i + 24]]
        for k, m, (t, q) in zip(order[i: i + 24], g, A([au[m["at"]: m["at"] + m["n"]].astype(np.float32) / 32768 for m in g], [words(m["text"]) for m in g])): m["words"] = [[w, float(a), float(b)] for w, (a, b) in zip(words(m["text"]), t)]; sc[k] = q
    json.dump(me, open(f"/v/ls/{s}.json", "w")); shutil.copy(f.replace(".json", ".npy"), f"/v/ls/{s}.npy"); print(s, len(me), "utterances, path score p5 p50 p95:", np.percentile(sc, (5, 50, 95)).round(2), flush=True)
m = NemotronAsrStreamingForRNNT.from_pretrained(MD, dtype=torch.float32, attn_implementation="sdpa").eval().to(D); mel = Mel(); os.makedirs("/v/mix/targets", exist_ok=True); files = [f for f in sorted(glob.glob("/v/mix/*.json")) if not os.path.exists(f.replace("/mix/", "/mix/targets/").replace(".json", ".npz"))]; Q = queue.Queue(4)
[threading.Thread(target=lambda k: [Q.put((f, json.load(open(f)), np.load(f.replace(".json", ".npy")))) for f in files[k::3]], args=(k,), daemon=True).start() for k in range(3)]


@torch.inference_mode()
def decode(enc, valid):
    B, T, _ = enc.shape; d, j = m.decoder, m.joint; y, (h, c) = d.lstm(d.embedding(torch.full((B, 1), BL, device=D))); y = d.decoder_projector(y[:, 0]); out = []; rows = torch.arange(B, device=D)
    for t in range(T):
        act = t < valid
        for _ in range(10):
            k = j.head(torch.relu(enc[:, t] + y)).argmax(-1); act = act & (k != BL); on = act.nonzero()[:, 0]
            if not len(on): break
            out.append(torch.stack([rows[on], k[on]])); y2, (h2, c2) = d.lstm(d.embedding(k[on][:, None]), (h[:, on].contiguous(), c[:, on].contiguous())); h[:, on] = h2; c[:, on] = c2; y[on] = d.decoder_projector(y2[:, 0])
    res = [[] for _ in range(B)]
    for r, k in zip(*(torch.cat(out, 1).tolist() if out else ([], []))): res[r].append(k)
    return res


t0 = time.time(); H = kept = tot = 0.0
for n in range(len(files)):
    f, me, au = Q.get(); trust = not os.path.basename(f).startswith("ps"); order = np.argsort([u["n"] for u in me]); res = [None] * len(me); i = 0
    while i < len(order):
        L = me[order[min(len(order) - 1, i + 127)]]["n"]; b = order[i: i + max(8, min(256, int(1500 * 16000 / L)))]; i += len(b); wav = [au[me[k]["at"]: me[k]["at"] + me[k]["n"]].astype(np.float32) / 32768 for k in b]
        with torch.inference_mode(), torch.autocast("cuda", torch.bfloat16): x, ma = mel.batch([np.concatenate([w, np.zeros(16000, np.float32)]) for w in wav]); e = m.encoder(x, attention_mask=ma, num_lookahead_tokens=13)
        with torch.inference_mode(): hy = decode(m.encoder_projector(e.last_hidden_state.float()), e.attention_mask.sum(-1))
        use = []
        for k, w, h in zip(b, wav, hy):
            g = []
            for q in h:
                if PIECE[q].startswith("▁") or not g: g.append([])
                g[-1].append(q)
            g = [x for x in g if clean("".join(PIECE[q] for q in x))]; hw = [clean("".join(PIECE[q] for q in x)) for x in g]; ref = words(me[k]["text"]); rw = [clean(x) for x in ref]
            if len(hw) < 2 or Levenshtein.distance(hw, rw) > .3 * len(rw): continue
            if trust:
                G = [None] * len(rw)
                for op in Levenshtein.opcodes(hw, rw):
                    if op.tag == "equal":
                        for z in range(op.src_end - op.src_start): G[op.dest_start + z] = g[op.src_start + z]
                g = [x if x is not None else TK.encode(r.lower(), add_special_tokens=False).ids for x, r in zip(G, ref)]; hw = rw
            if all(g) and not any(0 in x for x in g): use.append((k, w, g, hw))
        for z in range(0, len(use), 48):
            u = use[z: z + 48]
            for (k, w, g, hw), (t, sc) in zip(u, A([x[1] for x in u], [x[3] for x in u])):
                if sc > -.6: res[k] = (g, t)
    off, tok, st, en, pu = [0], [], [], [], []
    for r in res:
        if r:
            for g, (s, e) in zip(*r):
                for q in g: tok.append(q); st.append(s); en.append(e); pu.append(not clean(PIECE[q]) and PIECE[q] != "▁")
        off.append(len(tok))
    np.savez(f.replace("/mix/", "/mix/targets/").replace(".json", ".npz"), off=np.array(off, np.int32), tok=np.array(tok, np.int16), start=np.array(st, np.float32), end=np.array(en, np.float32), punct=np.array(pu, bool)); H += sum(u["n"] for u in me) / 5.76e7; kept += sum(r is not None for r in res); tot += len(res)
    if n % 10 == 9 or n + 1 == len(files): print(f"{n + 1}/{len(files)} shards, {H:.0f} h in {time.time() - t0:.0f} s, {kept / tot * 100:.0f} % of the utterances kept", flush=True)
