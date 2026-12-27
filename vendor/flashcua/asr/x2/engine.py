"""X2Streaming-ASR live on one GPU. Every 80 ms of audio: features, 4 encoder frames, one audio token, and the language model decides to wait or to write. The audio token and the
"write" marker that would follow it go through the model together, so the decision and the first piece of text come out of one pass; further pieces take one pass each.
All tensors are fixed and every pass is a CUDA graph, one for each size of the context (the passes read only as much of it as is filled)."""
import json, time
import numpy as np, torch, torch.nn.functional as F
from safetensors.torch import load_file
from transformers.audio_utils import mel_filter_bank
PAD, W, BOS, EOS, STEP, LEFT = 32, 33, 1, 2, 1280, 32  # ids; samples of a step; steps of silence in front


class Engine:
    def __init__(self, path="/v/X2Streaming-ASR-4B-1009", sizes=(256, 512, 1024, 2048), lang=1, dt=torch.bfloat16, state=None, fuse=True):
        D = "cuda"; self.D, self.dt, self.sizes = D, dt, sizes; s = state or load_file(path + "/model.safetensors", device=D); g = lambda k: s[k].to(D, dt); self.fb = torch.from_numpy(np.ascontiguousarray(mel_filter_bank(201, 128, 0.0, 8000.0, 16000, norm="slaney", mel_scale="slaney"))).float().to(D); self.hw = torch.hann_window(400, device=D)
        self.c1, self.c2 = [(g(f"audio_tower.embedder.conv{i}.weight"), g(f"audio_tower.embedder.conv{i}.bias")) for i in (1, 2)]; self.E, self.M = [], []
        for i in range(32): p = f"audio_tower.layers.{i}."; self.E.append(dict(n1=g(p + "self_attn_layer_norm.weight"), qkv=torch.cat([g(p + f"self_attn.{x}_proj.weight") for x in "qkv"]), b=torch.cat([g(p + "self_attn.q_proj.bias"), torch.zeros(2048, device=D, dtype=dt), g(p + "self_attn.v_proj.bias")]), o=(g(p + "self_attn.o_proj.weight"), g(p + "self_attn.o_proj.bias")), n2=g(p + "final_layer_norm.weight"), gu=torch.cat([g(p + "mlp.gate_proj.weight"), g(p + "mlp.up_proj.weight")]), d=(g(p + "mlp.down_proj.weight"), g(p + "mlp.down_proj.bias"))))
        self.en = g("audio_tower.norm.weight"); self.p1, self.p2 = g("multi_modal_projector.linear_1.weight"), g("multi_modal_projector.linear_2.weight"); L = "language_model.model."
        for i in range(26): p = L + f"layers.{i}."; self.M.append(dict(n1=g(p + "input_layernorm.weight"), qkv=torch.cat([g(p + f"self_attn.{x}_proj.weight") for x in "qkv"]), o=g(p + "self_attn.o_proj.weight"), n2=g(p + "post_attention_layernorm.weight"), gu=torch.cat([g(p + "mlp.gate_proj.weight"), g(p + "mlp.up_proj.weight")]), d=g(p + "mlp.down_proj.weight")))
        self.mn, self.emb, self.lang = g(L + "norm.weight"), g(L + "embed_tokens.weight"), g("language_tag_embed.embed.weight")[lang]; inv = lambda d: 1.0 / (1e6 ** (torch.arange(0, d, 2, device=D).float() / d)); self.ie, self.im = inv(64), inv(128); z = lambda *a, t=dt: torch.zeros(*a, device=D, dtype=t); self.R = 752
        self.ek, self.ev = z(32, 32, self.R, 64), z(32, 32, self.R, 64); self.mk, self.mv = z(26, 8, sizes[-1], 128), z(26, 8, sizes[-1], 128); self.wav, self.new = z(240, t=torch.float32), z(STEP, t=torch.float32); self.m1, self.h1 = z(1, 128, 2), z(1, 1280, 1)
        self.n, self.t, self.tok, self.out, self.pr = z(1, t=torch.long), z(1, t=torch.long), z(1, t=torch.long), z(2, t=torch.long), z(1, t=torch.float32); self.host = torch.zeros(2, dtype=torch.long).pin_memory(); self.htok = torch.zeros(1, dtype=torch.long).pin_memory(); self.state = (self.ek, self.ev, self.mk, self.mv, self.wav, self.m1, self.h1, self.n, self.t); self.G = {}; pool = None; self.thr = torch.full((), 2.0, device=D)  # write as soon as P(write) reaches this (2: only when it is the likeliest)
        if fuse: self.enc_layer, self.lm_layer = torch.compile(self.enc_layer, fullgraph=True, dynamic=False), torch.compile(self.lm_layer, fullgraph=True, dynamic=False)
        for L_ in sizes:
            for nm, f in (("listen", lambda: self.listen(L_)), ("text", lambda: self.text(L_))):
                for _ in range(2): f()
                q = torch.cuda.CUDAGraph(); torch.cuda.synchronize()
                with torch.cuda.graph(q, pool=pool): f()
                pool = pool or q.pool(); self.G[nm, L_] = q
        for x in self.state: x.zero_()
        self.at = self.steps = 0; self.tok.fill_(BOS); self.run("text", 1); sil = torch.zeros(STEP).pin_memory()
        for _ in range(LEFT): self.new.copy_(sil); self.run("listen", 1)
        self.snap = [x.clone() for x in self.state]; self.at0 = self.at; self.reset()

    def reset(self):
        for x, y in zip(self.state, self.snap): x.copy_(y)
        self.at = self.at0

    norm = staticmethod(lambda x, w: w * (x.float() * torch.rsqrt(x.float().square().mean(-1, keepdim=True) + 1e-5)).to(x.dtype))

    @staticmethod
    def cs(pos, inv, dt): a = pos.float()[:, None] * inv; a = torch.cat([a, a], -1); return a.cos().to(dt), a.sin().to(dt)

    rot = staticmethod(lambda x, c, s: x * c + torch.cat([-x[..., x.shape[-1] // 2:], x[..., : x.shape[-1] // 2]], -1) * s)

    def enc_layer(self, x, n1, qkv, b, ow, ob, n2, gu, dw, db, K, V, c, s, slot, ok):
        q, k, v = F.linear(self.norm(x, n1), qkv, b).view(4, 3, 32, 64).permute(1, 2, 0, 3); q, k = self.rot(q, c, s), self.rot(k, c, s); K.index_copy_(1, slot, k); V.index_copy_(1, slot, v)
        x = x + F.linear(F.scaled_dot_product_attention(q[None], K[None], V[None], attn_mask=ok[None])[0].transpose(0, 1).reshape(4, 2048), ow, ob); a, b = F.linear(self.norm(x, n2), gu).chunk(2, -1); return x + F.linear(F.silu(a) * b, dw, db)

    def lm_layer(self, x, n1, qkv, o, n2, gu, d, K, V, c, s, pos, ok):
        N, L = x.shape[0], ok.shape[-1]; q, k, v = F.linear(self.norm(x, n1), qkv).split((4096, 1024, 1024), -1); q = self.rot(q.reshape(N, 32, 128).transpose(0, 1), c, s); k = self.rot(k.reshape(N, 8, 128).transpose(0, 1), c, s); K.index_copy_(1, pos, k); V.index_copy_(1, pos, v.reshape(N, 8, 128).transpose(0, 1))
        a = F.scaled_dot_product_attention(q.reshape(8, 4 * N, 128)[None], K[None, :, :L], V[None, :, :L], attn_mask=ok)[0]; x = x + F.linear(a.reshape(32, N, 128).transpose(0, 1).reshape(N, 4096), o); a, b = F.linear(self.norm(x, n2), gu).chunk(2, -1); return x + F.linear(F.silu(a) * b, d)

    def hear(self):
        """new samples -> the audio token's embedding"""
        x = torch.cat([self.wav, self.new]); self.wav.copy_(x[-240:]); s = torch.fft.rfft(x.unfold(0, 400, 160) * self.hw); m = torch.log10(((s.real.square() + s.imag.square()) @ self.fb).clamp_min(1e-10)).clamp_min(1.5 - 8.0); m = ((m + 4.0) / 4.0).T[None].to(self.dt)
        a = torch.cat([self.m1, m], 2); self.m1.copy_(m[..., -2:]); h = F.gelu(F.conv1d(a, *self.c1)); a = torch.cat([self.h1, h], 2); self.h1.copy_(h[..., -1:]); x = F.gelu(F.conv1d(a, *self.c2, stride=2))[0].T; D = self.D
        pos = self.t * 4 + torch.arange(4, device=D); slot = pos % self.R; last = self.t * 4 + 3; ab = last - (last - torch.arange(self.R, device=D)) % self.R; age = pos[:, None] - ab[None]; ok = ((age >= 0) & (age < 750) & (ab >= 0))[None]
        ce, se = self.cs(pos, self.ie, x.dtype)
        for i, l in enumerate(self.E): x = self.enc_layer(x, l["n1"], l["qkv"], l["b"], *l["o"], l["n2"], l["gu"], *l["d"], self.ek[i], self.ev[i], ce, se, slot, ok)
        self.t.add_(1); return F.linear(F.gelu(F.linear(self.norm(x, self.en).reshape(1, 5120), self.p1)), self.p2)

    def lm(self, x, L):
        """rows of embeddings at positions n, n + 1, ... -> logits"""
        N = x.shape[0]; x = x + self.lang; pos = self.n + torch.arange(N, device=self.D); ok = (torch.arange(L, device=self.D)[None] <= pos[:, None])[None, None]
        cm, sm = self.cs(pos, self.im, x.dtype); ok = ok.expand(1, 8, N, L).repeat(1, 1, 4, 1)
        for i, l in enumerate(self.M): x = self.lm_layer(x, l["n1"], l["qkv"], l["o"], l["n2"], l["gu"], l["d"], self.mk[i], self.mv[i], cm, sm, pos, ok)
        return F.linear(self.norm(x, self.mn), self.emb)

    @torch.inference_mode()
    def listen(self, L):
        g = self.lm(torch.cat([self.hear(), self.emb[W][None]]), L); p = g[0].float().softmax(-1)[W]; self.pr.copy_(p[None]); a = g.argmax(-1); self.out.copy_(torch.stack([torch.where(p >= self.thr, W, a[0]), a[1]]))

    @torch.inference_mode()
    def text(self, L): self.out[:1].copy_(self.lm(self.emb[self.tok], L).argmax(-1))

    def run(self, nm, add):
        L = next(s for s in self.sizes if s >= self.at + 2); self.G[nm, L].replay(); self.host.copy_(self.out); r = self.host.tolist(); self.move(add); return r

    def move(self, k): self.at += k; self.n.add_(k)

    def step(self, audio, on_text=None):
        """1280 samples (pinned) -> the text ids written now, each passed to on_text the moment it is known"""
        self.new.copy_(audio, non_blocking=True); a, t = self.run("listen", 1); ids = []
        if a != W: return ids
        self.move(1)
        for _ in range(64):
            if t == EOS: break
            if t not in (PAD, W, BOS): ids.append(t); on_text and on_text(t)
            self.htok[0] = t; self.tok.copy_(self.htok, non_blocking=True); t = self.run("text", 1)[0]
        return ids
