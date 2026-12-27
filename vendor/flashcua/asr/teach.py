"""Training targets: the original model's transcript (its best look-ahead, with punctuation and capitals), corrected to the reference words; every token with the start and end
of its word.   /v/ls/targets/<shard>.npz: utt offsets, tok, start, end, punct (1: a punctuation piece, due with the next word)"""
import glob, json, os, queue, re, threading, time
from concurrent.futures import ProcessPoolExecutor
import numpy as np, torch
from tokenizers import Tokenizer
from feat import Mel
MD = "/v/nemotron-speech-streaming-en-0.6b"; BL = 1024; D = "cuda"; clean = lambda s: re.sub(r"[^a-z0-9']", "", s.lower()); TK = Tokenizer.from_file(MD + "/tokenizer.json"); PIECE = [TK.id_to_token(i) for i in range(1024)]


def targets(a):
    from rapidfuzz.distance import Levenshtein
    meta, hyps = a; off, tok, st, en, pu, bad, tot = [0], [], [], [], [], 0, 0
    for m, h in zip(meta, hyps):
        g = []
        for k in h:
            if PIECE[k].startswith("▁") or not g: g.append([])
            g[-1].append(int(k))
        g = [x for x in g if clean("".join(PIECE[k] for k in x))]; hw = [clean("".join(PIECE[k] for k in x)) for x in g]; ref = [w for w in m["words"] if clean(w[0])]; rw = [clean(w[0]) for w in ref]; use = [None] * len(rw)
        for op in Levenshtein.opcodes(hw, rw):
            if op.tag == "equal":
                for i in range(op.src_end - op.src_start): use[op.dest_start + i] = g[op.src_start + i]
        miss = sum(u is None for u in use); tot += len(rw); bad += miss
        if rw and miss <= .34 * len(rw):
            for u, (w, s, e) in zip(use, ref):
                for k in (u if u is not None else TK.encode(w.lower(), add_special_tokens=False).ids): tok.append(k); st.append(s); en.append(e); pu.append(not clean(PIECE[k]) and PIECE[k] != "▁")
        off.append(len(tok))
    return np.array(off, np.int32), np.array(tok, np.int16), np.array(st, np.float32), np.array(en, np.float32), np.array(pu, bool), bad, tot


if __name__ == "__main__":
    from transformers import NemotronAsrStreamingForRNNT
    m = NemotronAsrStreamingForRNNT.from_pretrained(MD, dtype=torch.float32, attn_implementation="sdpa").eval().to(D); mel = Mel(); os.makedirs("/v/ls/targets", exist_ok=True)
    files = [f for f in sorted(glob.glob("/v/ls/train/*.json")) if not os.path.exists(f.replace("/train/", "/targets/").replace(".json", ".npz"))]; q = queue.Queue(6); nl = 4
    def load(k):
        for f in files[k::nl]: q.put((f, json.load(open(f)), np.load(f.replace(".json", ".npy"))))
    [threading.Thread(target=load, args=(k,), daemon=True).start() for k in range(nl)]; pool = ProcessPoolExecutor(14, mp_context=__import__("multiprocessing").get_context("spawn")); t0 = time.time(); jobs = []; hours = 0

    @torch.inference_mode()
    def decode(enc, valid):
        B, T, _ = enc.shape; d, j = m.decoder, m.joint; y, (h, c) = d.lstm(d.embedding(torch.full((B, 1), BL, device=D))); y = d.decoder_projector(y[:, 0]); out = []; rows = torch.arange(B, device=D)
        for t in range(T):
            act = t < valid
            for _ in range(10):
                k = j.head(torch.relu(enc[:, t] + y)).argmax(-1); act = act & (k != BL); on = act.nonzero()[:, 0]
                if not len(on): break
                out.append(torch.stack([rows[on], k[on]])); y2, (h2, c2) = d.lstm(d.embedding(k[on][:, None]), (h[:, on].contiguous(), c[:, on].contiguous())); h[:, on] = h2; c[:, on] = c2; y[on] = d.decoder_projector(y2[:, 0])
        o = torch.cat(out, 1).cpu().numpy(); res = [[] for _ in range(B)]
        for r, k in zip(*o.tolist()): res[r].append(k)
        return res
    for n in range(len(files)):
        f, me, au = q.get(); order = np.argsort([u["n"] for u in me]); hyps = [None] * len(me); i = 0
        while i < len(order):
            L = me[order[min(len(order) - 1, i + 255)]]["n"]; b = order[i: i + max(16, min(768, int(3600 * 16000 * 1.2 / L)))]; i += len(b)
            with torch.inference_mode(), torch.autocast("cuda", torch.bfloat16): x, ma = mel.batch([np.concatenate([au[me[k]["at"]: me[k]["at"] + me[k]["n"]].astype(np.float32) / 32768, np.zeros(16000, np.float32)]) for k in b]); e = m.encoder(x, attention_mask=ma, num_lookahead_tokens=6)
            with torch.inference_mode(): e2 = m.encoder_projector(e.last_hidden_state.float())
            for k, h in zip(b, decode(e2, e.attention_mask.sum(-1))): hyps[k] = h
        hours += sum(u["n"] for u in me) / 16000 / 3600; jobs.append((f, pool.submit(targets, (me, hyps))))
        if n % 10 == 9 or n + 1 == len(files): print(f"{n + 1}/{len(files)} shards, {hours:.0f} h of audio in {time.time() - t0:.0f} s", flush=True)
    B = T = kept = U = 0
    for f, j in jobs:
        o, tk, s, e, p, bad, tot = j.result(); np.savez(f.replace("/train/", "/targets/").replace(".json", ".npz"), off=o, tok=tk, start=s, end=e, punct=p); B += bad; T += tot; U += len(o) - 1; kept += int((np.diff(o) > 0).sum())
    print(f"{U} utterances, {kept} kept; {B / T * 100:.2f} % of the words differ from the reference, total {time.time() - t0:.0f} s")
