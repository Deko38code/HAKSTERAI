"""When would live streaming show each token? Whole utterances under the streaming attention mask give the same tokens on the same frames as a live stream.
Each utterance runs at several time offsets (phases: p x 10 ms of silence in front moves the 80 ms frame grid), each decoded with several biases against blank.
/out/<name>.npz: for every run (lookahead, phase, bias, utterance) its tokens and the encoder frame of each."""
import argparse, json, time
import numpy as np, torch
from feat import Mel
from transformers import AutoProcessor, NemotronAsrStreamingForRNNT
ap = argparse.ArgumentParser(); ap.add_argument("--n", type=int, default=600); ap.add_argument("--sets", default="test_clean,test_other"); ap.add_argument("--look", default="0"); ap.add_argument("--phases", default="0,1,2,3,4,5,6,7")
ap.add_argument("--bias", default="0,1,2,3,4,5,6,8"); ap.add_argument("--name", default="emit"); ap.add_argument("--model", default="/v/nemotron-speech-streaming-en-0.6b"); ap.add_argument("--dtype", default="float32"); ap.add_argument("--tail", type=float, default=1.0); ap.add_argument("--peek", type=int, default=0, help="after every frame also the next PEEK symbols that are not blank, from a copy of the state"); a = ap.parse_args()
ints = lambda s: [int(x) for x in s.split(",")]; D = "cuda"; torch.backends.cuda.matmul.allow_tf32 = True
ft = ".pt" in a.model
if ft:
    from net import load
    net = load(a.model); m = net.m
else: m = NemotronAsrStreamingForRNNT.from_pretrained("/v/nemotron-speech-streaming-en-0.6b", dtype=torch.float32, attn_implementation="sdpa").eval().to(D)
fe = AutoProcessor.from_pretrained("/v/nemotron-speech-streaming-en-0.6b").feature_extractor
mel = Mel()
with torch.inference_mode():  # against the model's own extractor
    w0 = np.random.default_rng(0).normal(size=33333).astype(np.float32) * .1; r0 = fe([w0], sampling_rate=16000, return_tensors='pt'); q0, _ = mel.batch([w0]); n0 = min(q0.shape[1], r0['input_features'].shape[1]); print('mel difference', (q0[0, :n0].cpu() - r0['input_features'][0, :n0]).abs().max().item(), q0.shape, r0['input_features'].shape)
BL = 1024; bias = torch.tensor([float(x) for x in a.bias.split(",")], device=D); P = ints(a.phases); utt = []
for s in a.sets.split(","):
    au = np.load(f"/v/ls/{s}.npy", mmap_mode="r"); me = json.load(open(f"/v/ls/{s}.json")); pick = np.random.default_rng(0).permutation(len(me))[: a.n]
    utt += [(s, int(i), np.asarray(au[me[i]["at"]: me[i]["at"] + me[i]["n"]], dtype=np.float32) / 32768) for i in pick]
utt.sort(key=lambda u: len(u[2])); print(len(utt), "utterances,", round(sum(len(u[2]) for u in utt) / 16000 / 3600, 2), "h;", torch.cuda.get_device_name(), flush=True)


@torch.inference_mode()
def decode(enc, valid):
    """enc [rows, frames, 640] -> tokens, rows, frames of greedy decoding for every bias."""
    R, T, _ = enc.shape; nb = len(bias); B = R * nb; d, j = m.decoder, m.joint; W = [enc.new_zeros(2, B, 640) for _ in range(2)]; L = lambda ids, h, c: d.lstm(d.embedding(ids[:, None]), (h, c))
    y, (h, c) = L(torch.full((B,), BL, device=D), *W); y = d.decoder_projector(y[:, 0]); out = []; bi = bias.repeat_interleave(R); rows = torch.arange(B, device=D); pk = [torch.zeros(B, T, a.peek, dtype=x, device=D) for x in (torch.int16, torch.float16, torch.float16)]
    for t in range(T):
        e = enc[:, t].repeat(nb, 1); act = (t < valid).repeat(nb)
        live = act
        for _ in range(10):
            z = j.head(torch.relu(e + y)); z[:, BL] -= bi; k = z.argmax(-1); act = act & (k != BL)
            on = act.nonzero()[:, 0]
            if not len(on): break
            out.append(torch.stack([rows[on], k[on], torch.full_like(on, t)])); y2, (h2, c2) = L(k[on], h[:, on].contiguous(), c[:, on].contiguous()); h[:, on] = h2; c[:, on] = c2; y[on] = d.decoder_projector(y2[:, 0])
        if a.peek:
            py, ph, pc = y, h, c
            for q in range(a.peek):
                pr = j.head(torch.relu(e + py)).softmax(-1); nob = 1 - pr[:, BL]; pr[:, BL] = 0; v, k = pr.max(-1); pk[0][:, t, q] = torch.where(live, k, -1).short(); pk[1][:, t, q] = (v / nob.clamp_min(1e-9)).half(); pk[2][:, t, q] = nob.half()
                if q + 1 < a.peek: py, (ph, pc) = L(k, ph, pc); py = d.decoder_projector(py[:, 0])
    return torch.cat(out, 1).cpu().numpy(), [x.cpu().numpy() for x in pk]


res = {"utt": [], "tok": [], "frame": []}; runs = []; peeks = []; t0 = time.time(); i = 0
while i < len(utt):
    n = max(1, min(len(utt) - i, int(60 * 16000 * 10 / (len(utt[min(i + 63, len(utt) - 1)][2]) + 16000) / len(P)))) if a.n > 8 else 1; b = utt[i: i + n]
    wav = [np.concatenate([np.zeros(p * 160, np.float32), u[2], np.zeros(int(a.tail * 16000), np.float32)]) for p in P for u in b]
    with torch.inference_mode(): x, ma = mel.batch(wav)
    for r in ints(a.look):
        with torch.inference_mode(), torch.autocast("cuda", torch.bfloat16, enabled=a.dtype == "bfloat16"): e = m.encoder(x, attention_mask=ma, num_lookahead_tokens=r)
        for hd in (range(len(net.leads)) if ft else [None]):  # (a fine-tuned model: column 0 of runs is the head's deadline in ms, not the look-ahead)
            with torch.inference_mode(): e2 = (m.encoder_projector if hd is None else net.heads[hd])(e.last_hidden_state.float())
            o, pk = decode(e2, e.attention_mask.sum(-1)); peeks += [[x[q] for x in pk] for q in range(len(pk[0]))]; R = len(wav); base = len(runs)
            runs += [(r if hd is None else round(net.leads[hd][1] * 1000), P[q // n], float(bv), i + q % n) for bv in bias.tolist() for q in range(R)]; o[0] += base; res["tok"].append(o)
    i += n
o = np.concatenate(res["tok"], 1); order = np.lexsort((np.arange(o.shape[1]), o[0])); o = o[:, order]
print(f"{len(runs)} runs, {o.shape[1]} tokens in {time.time() - t0:.0f} s, peak {torch.cuda.max_memory_allocated() / 1e9:.0f} GB")
ex = {}
if a.peek:
    ln = np.array([len(x[0]) for x in peeks]); ex = dict(peek_at=np.concatenate([[0], np.cumsum(ln)]), peek_tok=np.concatenate([x[0] for x in peeks]), peek_q=np.concatenate([x[1] for x in peeks]), peek_nb=np.concatenate([x[2] for x in peeks]))
np.savez_compressed(f"/out/{a.name}.npz", ft=ft, **ex, runs=np.array(runs, np.float32), utt=np.array([f"{s}:{k}" for s, k, _ in utt]), run=o[0].astype(np.int32), tok=o[1].astype(np.int16), frame=o[2].astype(np.int16))
import shutil; [shutil.copy(f"/v/ls/{s}.json", "/out/") for s in a.sets.split(",")]; shutil.copy("/v/nemotron-speech-streaming-en-0.6b/tokenizer.json", "/out/nemotron_tokenizer.json")
