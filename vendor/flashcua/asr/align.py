"""When each word of a known text starts and ends: letters of wav2vec 2.0 (CTC, 20 ms frames) along the best path, then shifts fitted to LibriSpeech's own word times.
python align.py: fits and reports them"""
import json, re
import numpy as np, torch
D = "cuda"


class Aligner:
    def __init__(self, shifts=(0.0, 0.0, 0.0)):
        from transformers import Wav2Vec2ForCTC, AutoTokenizer
        n = "facebook/wav2vec2-large-960h-lv60-self"; self.m = Wav2Vec2ForCTC.from_pretrained(n, dtype=torch.float32, attn_implementation="sdpa").eval().to(D); self.v = AutoTokenizer.from_pretrained(n).get_vocab(); self.shifts = shifts

    def chars(self, words):
        """letter ids and the word of each ('|' between words: -1); a word without letters, such as a number, is one wildcard (id 99)"""
        c, w = [], []
        for i, x in enumerate(words):
            q = [self.v[k] for k in re.sub(r"[^A-Z']", "", x.upper()) if k in self.v] if not re.search(r"\d", x) else []
            if i: c.append(self.v["|"]); w.append(-1)
            c += q or [99]; w += [i] * max(1, len(q))
        return c, w

    @torch.inference_mode()
    def __call__(self, wavs, texts):
        """float arrays, word lists -> for each [(start, end)] in s, and the path's mean log probability per frame"""
        B = len(wavs); n = torch.tensor([len(w) for w in wavs], device=D); x = torch.zeros(B, int(n.max()), device=D); am = torch.arange(x.shape[1], device=D)[None] < n[:, None]
        for i, w in enumerate(wavs): t = torch.from_numpy(np.asarray(w, np.float32)).to(D); x[i, : len(w)] = (t - t.mean()) / (t.std() + 1e-5)
        with torch.autocast("cuda", torch.bfloat16): lp = self.m(x, attention_mask=am.long()).logits
        lp = lp.float().log_softmax(-1); T = lp.shape[1]; V = ((n - 400) // 320 + 1).clamp(1, T); C = [self.chars(t) for t in texts]; L = max(len(c) for c, _ in C); tk = torch.zeros(B, L, dtype=torch.long); ln = torch.tensor([len(c) for c, _ in C])
        for i, (c, _) in enumerate(C): tk[i, : len(c)] = torch.tensor(c)
        tk = tk.to(D); wild = tk == 99; em = lp.gather(2, torch.where(wild, 0, tk)[:, None].expand(-1, T, -1)); em = torch.where(wild[:, None], lp[..., 1:].max(-1, keepdim=True).values, em); bl = lp[..., 0]; same = torch.cat([torch.ones(B, 1, dtype=torch.bool, device=D), tk[:, 1:] == tk[:, :-1]], 1); NO = -1e9
        b = torch.full((B, L + 1), NO, device=D); b[:, 0] = 0; c = torch.full((B, L), NO, device=D); pb = torch.zeros(T, B, L + 1, dtype=torch.uint8, device=D); pc = torch.zeros(T, B, L, dtype=torch.uint8, device=D)
        for t in range(T):
            c0 = torch.cat([torch.full((B, 1), NO, device=D), c], 1); fb = torch.stack([b, c0]); nb, pb[t] = fb.max(0); fc = torch.stack([c, b[:, :-1], torch.where(same, NO, c0[:, :-1])]); nc, pc[t] = fc.max(0); live = (t < V)[:, None]; b = torch.where(live, nb + bl[:, t, None], b); c = torch.where(live, nc + em[:, t], c)
        r = torch.arange(B, device=D); ld = ln.to(D); e1, e2 = b[r, ld], c[r, ld - 1]; score = (torch.maximum(e1, e2) / V).cpu().numpy(); inc = (e2 >= e1).cpu().numpy(); pb, pc = pb.cpu().numpy(), pc.cpu().numpy(); V = V.cpu().numpy(); out = []; a0, a1, a2 = self.shifts
        for i, (cs, ws) in enumerate(C):
            j, on = len(cs), bool(inc[i]); f0, f1 = np.full(len(cs), -1), np.full(len(cs), -1)  # j tokens written; on: in token j - 1
            for t in range(V[i] - 1, -1, -1):
                if on:
                    k = j - 1; f1[k] = t if f1[k] < 0 else f1[k]; f0[k] = t; q = pc[t, i, k]
                    if q: j -= 1; on = q == 2
                else: on = bool(pb[t, i, j])
            ws = np.array(ws); N = ws.max() + 1; s = np.array([f0[ws == w].min() for w in range(N)]) * .02 + .0125; e = np.array([f1[ws == w].max() for w in range(N)]) * .02 + .0125; nx = np.append(s[1:], 1e9); e = np.minimum(e + a1, nx + a2); s = np.maximum(s + a0, 0); s[1:] = np.maximum(s[1:], e[:-1]); out.append((np.stack([s, np.maximum(e, s + .02)], 1), score[i]))
        return out


if __name__ == "__main__":
    import glob; A = Aligner(); f = sorted(glob.glob("/v/ls/train/train_other*.json"))[5]; me = sorted([m for m in json.load(open(f)) if m["words"]], key=lambda m: m["n"])[200:2200:4]; au = np.load(f.replace(".json", ".npy"), mmap_mode="r"); R = []
    for i in range(0, len(me), 32):
        g = me[i: i + 32]
        for m, (t, sc) in zip(g, A([au[m["at"]: m["at"] + m["n"]].astype(np.float32) / 32768 for m in g], [[w[0] for w in m["words"]] for m in g])):
            w = np.array([[x[1], x[2]] for x in m["words"]]); nx = np.append(t[1:, 0], 99); R += [(a, b, c, d, e) for (a, b), (c, d), e in zip(w, t, nx)]
    R = np.array(R); s, e, s1, e1, nx = R.T; a0 = np.median(s - s1); best = min((np.mean(np.abs(np.minimum(e1 + a, nx + b) - e)), a, b) for a in np.arange(-.02, .2, .01) for b in np.arange(-.12, .06, .01)); q = lambda x: " ".join(f"{np.percentile(x, p) * 1e3:.0f}" for p in (5, 25, 50, 75, 95))
    print(f"{len(R)} words. Shifts: start {a0:.3f}, end {best[1]:.3f}, before the next word {best[2]:.3f}. Error (ms; p5 p25 p50 p75 p95): start {q(s1 + a0 - s)} | end {q(np.minimum(e1 + best[1], nx + best[2]) - e)}; within 50 ms: start {np.mean(abs(s1 + a0 - s) < .05) * 100:.0f} %, end {np.mean(abs(np.minimum(e1 + best[1], nx + best[2]) - e) < .05) * 100:.0f} %")
