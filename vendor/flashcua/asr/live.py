"""The live engine: every 10 ms of audio one new mel frame, one encoder step of one of the 8 offset copies (phases), and that phase's heads write what is due.
All tensors are fixed, so the encoder step and the write step are CUDA graphs.   python live.py --model /v/ft/c.pt: the same tokens as emit.py's whole-utterance run? and the time of a tick"""
import torch, torch.nn.functional as F
from net import Net, BL, load
from feat import Mel
P, C = 8, 70  # phases, frames of context


class Live:
    def __init__(self, net, dtype=torch.bfloat16, dev="cuda"):
        m = net.m; e = m.encoder; self.dev, self.dt = dev, dtype; w = lambda p: p.detach().to(dev, dtype); self.H = len(net.heads); H = self.H; self.mel = Mel(dev); self.joint = (w(m.joint.head.weight).float(), w(m.joint.head.bias).float())
        self.sub = [(x.weight.detach().float().to(dev), x.bias.detach().float().to(dev)) for x in (e.subsampling.conv_in, e.subsampling.layers[0].depthwise_conv, e.subsampling.layers[0].pointwise_conv, e.subsampling.layers[1].depthwise_conv, e.subsampling.layers[1].pointwise_conv, e.subsampling.linear)]
        d = torch.arange(C, -1, -1, device=dev).float()[:, None] * (1.0 / (10000.0 ** (torch.arange(0, 1024, 2, device=dev).float() / 1024))); pe = torch.stack([d.sin(), d.cos()], -1).flatten(1); self.L = []  # distances 70 .. 0
        for l in e.layers:
            a = l.self_attn; ln = lambda n: (w(n.weight), w(n.bias)); ff = lambda n, f: (ln(n), w(f.linear1.weight), w(f.linear2.weight)); rk = a.relative_k_proj(pe.to(a.relative_k_proj.weight)).view(C + 1, 8, 128)
            self.L.append(dict(f1=ff(l.norm_feed_forward1, l.feed_forward1), f2=ff(l.norm_feed_forward2, l.feed_forward2), na=ln(l.norm_self_att), qkv=torch.cat([w(a.q_proj.weight), w(a.k_proj.weight), w(a.v_proj.weight)]), o=w(a.o_proj.weight), u=w(a.bias_u), rk=w(rk), rv=w((a.bias_v[None] * rk).sum(-1)),
                               nc=ln(l.norm_conv), p1=w(l.conv.pointwise_conv1.weight[..., 0]), dw=w(l.conv.depthwise_conv.weight[:, 0]), cn=ln(l.conv.norm), p2=w(l.conv.pointwise_conv2.weight[..., 0]), no=ln(l.norm_out)))
        N = len(self.L); z = lambda *s, t=dtype: torch.zeros(*s, device=dev, dtype=t); self.K, self.V, self.cv = z(N, P, C, 8, 128), z(N, P, C, 8, 128), z(N, P, 8, 1024); self.heads = (torch.stack([h.weight.detach() for h in net.heads]).float().to(dev), torch.stack([h.bias.detach() for h in net.heads]).float().to(dev))
        self.feats = z(15, 128, t=torch.float32); self.win = z(401, t=torch.float32); self.new = z(160, t=torch.float32); self.p = z(1, t=torch.long); self.n = z(1, t=torch.long); self.enc = z(H, 640, t=torch.float32)
        dc = m.decoder; self.emb = dc.embedding.weight.detach().float().to(dev); self.lw = [[getattr(dc.lstm, f"{k}_l{i}").detach().float().to(dev) for k in ("weight_ih", "weight_hh", "bias_ih", "bias_hh")] for i in range(2)]; self.dp = (dc.decoder_projector.weight.detach().float().to(dev), dc.decoder_projector.bias.detach().float().to(dev))
        self.h, self.c, self.y = z(2, P * H, 640, t=torch.float32), z(2, P * H, 640, t=torch.float32), z(P * H, 640, t=torch.float32); self.tok = z(H, t=torch.long); self.act = z(H, t=torch.bool); self.host = torch.zeros(H, dtype=torch.long).pin_memory(); self.g = []; self.y0 = self.lstm(torch.full((1,), BL, device=dev), torch.zeros(2, 1, 640, device=dev), torch.zeros(2, 1, 640, device=dev)); self.reset()
        pool = None; g_ = []
        for f in (self.encode, self.write, self.listen):
            for _ in range(3): f()
            g = torch.cuda.CUDAGraph(); torch.cuda.synchronize()
            with torch.cuda.graph(g, pool=pool): f()
            pool = pool or g.pool(); g_.append(g)
        self.g = g_; self.reset()

    def reset(self):
        for x in (self.K, self.V, self.cv, self.win, self.p, self.n): x.zero_()
        self.feats.fill_(-24 * 0.6931471805599453)  # silence
        h, c, y = self.y0; self.h.copy_(h.expand_as(self.h)); self.c.copy_(c.expand_as(self.c)); self.y.copy_(y.expand_as(self.y)); self.tick = 1 - P
        if len(self.g) == 3: [self.step(torch.zeros(160).pin_memory()) for _ in range(P - 1)]  # the offset copies begin with silence: their first frames

    def lstm(self, ids, h, c):
        x = self.emb[ids]; H, Cc = [], []
        for i, (wi, wh, bi, bh) in enumerate(self.lw): a, f, g, o = (F.linear(x, wi, bi) + F.linear(h[i], wh, bh)).chunk(4, -1); cy = f.sigmoid() * c[i] + a.sigmoid() * g.tanh(); x = o.sigmoid() * cy.tanh(); H.append(x); Cc.append(cy)
        return torch.stack(H), torch.stack(Cc), F.linear(x, *self.dp)

    @torch.inference_mode()
    def listen(self):
        """new audio -> one more mel frame"""
        w = torch.cat([self.win[160:], self.new]); self.win.copy_(w); fs = torch.cat([self.feats[1:], self.mel.frames((w[1:] - 0.97 * w[:-1])[None])]); self.feats.copy_(fs); return fs

    @torch.inference_mode()
    def encode(self):
        """new audio -> mel frame -> the encoder frame of phase p, for every head"""
        fs = self.listen(); pos = self.n - 14 + torch.arange(15, device=self.dev); s = self.sub
        x = torch.where((pos >= 0)[:, None], fs, 0.0)[None, None]; k = self.n // 8  # (n: this phase's newest mel frame, 8 k)
        pad = lambda x: F.pad(x, (2, 1)); n1 = 4 * k - 6 + torch.arange(7, device=self.dev); n2 = 2 * k - 2 + torch.arange(3, device=self.dev); x = F.relu(F.conv2d(pad(x), *s[0], stride=2)) * (n1 >= 0)[None, None, :, None]
        x = F.relu(F.conv2d(F.conv2d(pad(x), *s[1], stride=2, groups=256), *s[2])) * (n2 >= 0)[None, None, :, None]; x = F.relu(F.conv2d(F.conv2d(pad(x), *s[3], stride=2, groups=256), *s[4])); x = F.linear(x.transpose(1, 2).reshape(1, -1), *s[5]).to(self.dt)
        age = torch.arange(C, -1, -1, device=self.dev); off = torch.where(age <= k, 0.0, float("-inf")).to(self.dt)  # frames from before the start
        K, V, cv = self.K.index_select(1, self.p)[:, 0], self.V.index_select(1, self.p)[:, 0], self.cv.index_select(1, self.p)[:, 0]; nk, nv, nc = [], [], []; ln = lambda x, n: F.layer_norm(x, (1024,), *n)
        for i, l in enumerate(self.L):
            x = x + .5 * F.linear(F.silu(F.linear(ln(x, l["f1"][0]), l["f1"][1])), l["f1"][2]); q, kk, vv = F.linear(ln(x, l["na"]), l["qkv"]).view(3, 8, 128); ks, vs = torch.cat([K[i], kk[None]]), torch.cat([V[i], vv[None]])
            a = ((ks * (q + l["u"])).sum(-1).float() + (l["rk"] * q).sum(-1).float() + l["rv"].float()) * 128 ** -.5 + off[:, None]; a = a.softmax(0).to(self.dt); x = x + F.linear((a[..., None] * vs).sum(0).view(1, 1024), l["o"]); nk.append(ks[1:]); nv.append(vs[1:])
            g = F.glu(F.linear(ln(x, l["nc"]), l["p1"]), -1); z = torch.cat([cv[i], g]); nc.append(z[1:]); g = F.silu(ln((z.T * l["dw"]).sum(-1)[None], l["cn"])); x = x + F.linear(g, l["p2"]); x = x + .5 * F.linear(F.silu(F.linear(ln(x, l["f2"][0]), l["f2"][1])), l["f2"][2]); x = ln(x, l["no"])
        self.K.index_copy_(1, self.p, torch.stack(nk)[:, None]); self.V.index_copy_(1, self.p, torch.stack(nv)[:, None]); self.cv.index_copy_(1, self.p, torch.stack(nc)[:, None]); self.enc.copy_((self.heads[0] @ x[0].float()) + self.heads[1]); self.act.fill_(True)

    @torch.inference_mode()
    def write(self):
        """one more symbol for every head of phase p that has not written blank yet; -1: nothing"""
        r = self.p * self.H + torch.arange(self.H, device=self.dev); y = self.y[r]; t = F.linear(F.relu(self.enc + y), *self.joint).argmax(-1); on = self.act & (t != BL); h, c = self.h[:, r], self.c[:, r]; h2, c2, y2 = self.lstm(t, h, c); o = on[None, :, None]
        self.h[:, r] = torch.where(o, h2, h); self.c[:, r] = torch.where(o, c2, c); self.y[r] = torch.where(on[:, None], y2, y); self.act.copy_(on); self.tok.copy_(torch.where(on, t, -1))

    def step(self, audio):
        """160 new samples (float, pinned) -> (phase, [tokens of every head])"""
        n = self.tick; p = n % P; self.tick += 1  # mel frame n is frame 8 k of the phase that had p x 10 ms of silence in front: n + pad = 8 k
        ph = (-n) % P; self.p.fill_(ph); self.n.fill_(n + ph); self.new.copy_(audio, non_blocking=True); self.g[0].replay(); out = [[] for _ in range(self.H)]
        for _ in range(10):
            self.g[1].replay(); self.host.copy_(self.tok); t = self.host.tolist()  # (waits for the GPU)
            if max(t) < 0: break
            for q, k in zip(out, t):
                if k >= 0: q.append(k)
        return ph, out

    def skip(self, audio):
        """160 new samples without a step of this tick's phase: only the features"""
        self.tick += 1; self.new.copy_(audio, non_blocking=True); self.g[2].replay()


if __name__ == "__main__":
    import argparse, json, time, numpy as np; ap = argparse.ArgumentParser(); ap.add_argument("--model", default="/v/ft/c.pt"); ap.add_argument("--n", type=int, default=12); ap.add_argument("--dtype", default="bfloat16"); ap.add_argument("--rt", type=int, default=0); a = ap.parse_args()
    net = load(a.model); mel = Mel(); t0 = time.time(); L = Live(net, getattr(torch, a.dtype)); print(f"graphs built in {time.time() - t0:.0f} s, {torch.cuda.get_device_name()}", flush=True)
    au = np.load("/v/ls/test_other.npy", mmap_mode="r"); me = json.load(open("/v/ls/test_other.json")); same = tot = 0; ms = []; bad = [0] * P
    for i in np.random.default_rng(1).permutation(len(me))[: a.n]:
        x = np.concatenate([np.asarray(au[me[i]["at"]: me[i]["at"] + me[i]["n"]], np.float32) / 32768, np.zeros(16000, np.float32)]); L.reset(); got = {(p, h): [] for p in range(P) for h in range(L.H)}
        # mel frame n looks at samples 160 n - 200 .. 160 n + 199: it is complete 200 samples after its middle, so tick n brings the samples up to 160 n + 200
        y = np.concatenate([x, np.zeros(400, np.float32)]); N = len(x) // 160; s = torch.from_numpy(np.concatenate([np.zeros(0, np.float32), y]))
        L.win[-40:] = s[:40].cuda()
        for n in range(N):
            b = s[160 * n + 40: 160 * n + 200].pin_memory(); t = time.perf_counter(); ph, o = L.step(b); ms.append((time.perf_counter() - t) * 1e3)
            for h, q in enumerate(o): got[ph, h] += [(k, (n + ph) // 8) for k in q]
        with torch.inference_mode():  # the whole utterance at once, as scored
            wav = [np.concatenate([np.zeros(p * 160, np.float32), x]) for p in range(P)]; f, ma = mel.batch(wav); e = net.encode(f, ma)
            for h in range(L.H):
                z = net.heads[h](e)
                for p in range(P):
                    hh, cc, yy = L.y0; ref = []
                    for t in range((N + p - 1) // 8 + 1):
                        for _ in range(10):
                            k = int(F.linear(F.relu(z[p, t][None] + yy), *L.joint).argmax())
                            if k == BL: break
                            ref.append((k, t)); hh, cc, yy = L.lstm(torch.tensor([k], device="cuda"), hh, cc)
                    tot += len(ref); same += len(set(ref) & set(got[p, h]))
                    bad[p] += ref != got[p, h]
    q = np.array(ms[200:]); print(f"{same} of {tot} tokens (symbol and frame) the same as in the whole-utterance run, streams that differ by phase {bad}; a tick: median {np.median(q):.2f} ms, p95 {np.percentile(q, 95):.2f}, p99 {np.percentile(q, 99):.2f}, max {q.max():.2f} ({len(q)} ticks; one every 10 ms is real time)")
