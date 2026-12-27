"""gld.cu against a torch reference of the drafter (its checkpoint's weights, dequantized; attention in torch over a random context):
per layer q and the final output, then the launches' time in a graph."""
import os
import time

import torch
import torch.nn.functional as F

os.environ.setdefault("GLD_LIB", os.environ.get("K_LIB", ""))
import gld
from glk import Ckpt

DA = "/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4-assistant"
M = "/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4"
dev = torch.device("cuda")
T, CTX, EPS = 16, int(os.environ.get("SEQ", "1000")), 1e-5
torch.manual_seed(0)
ck = gld.DCkpt(DA, dev)
t0 = time.time()
layers = [gld.Layer(ck, l) for l in range(5)]
print(f"packed in {time.time() - t0:.0f} s")
fnorm = ck("norm.weight").to(torch.bfloat16)
tk = Ckpt(M, dev)
ename = next(k for k in tk.map if k.endswith("embed_tokens.weight"))
ids = torch.tensor([200006] + [201818] * 15, device=dev)
et = tk(ename)
print("embedding", ename, tuple(et.shape), et.dtype)
if et.dtype == torch.uint8:  # (NVFP4)
    b = ename[: -len("weight")]
    emb = gld.dequant(et[ids], tk(b + "weight_scale")[ids].view(torch.uint8), float(tk(b + "weight_scale_2").float().max())).to(torch.bfloat16)
else:
    emb = et[ids].to(torch.bfloat16)
emb = emb.contiguous()
print("embedding rms", emb.float().pow(2).mean().sqrt().item())
del et
del tk
pos = torch.arange(CTX, CTX + T, device=dev)
inv = 1.0 / (500000.0 ** (torch.arange(0, 128, 2, device=dev).float() / 128))
fr = torch.arange(CTX + T + 8, device=dev).float()[:, None] * inv[None]
cs = torch.cat([fr.cos(), fr.sin()], -1).contiguous()

# ---- reference
bf = torch.bfloat16
W = lambda r: gld.dequant(*r).to(bf)
ACT = bf
lin = lambda x, w: F.linear(x.to(ACT), w.to(ACT))


def rms(x, w):
    x = x.float()
    x = (x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + EPS)).to(ACT)
    return (x * w).to(ACT)


def add_rms(x, r, w):
    x = x.float() + r.float()
    r = x.to(ACT)
    x = (x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + EPS)).to(ACT)
    return (x * w).to(ACT), r


def conv(x, coef, base):  # coef [T, 2 taps, NG], base [2 taps, H]
    c0 = base[0].float() + coef[:, 0].float().repeat_interleave(16, -1)
    c1 = base[1].float() + coef[:, 1].float().repeat_interleave(16, -1)
    xp = torch.cat([torch.zeros_like(x[:1]), x[:-1]]).float()
    return (c0 * x.float() + c1 * xp).to(ACT)


def rope(x):  # [T, heads, 128]
    c, s = cs[pos, :64][:, None], cs[pos, 64:][:, None]
    x1, x2 = x[..., :64].float(), x[..., 64:].float()
    return torch.cat([x1 * c - x2 * s, x2 * c + x1 * s], -1).to(ACT)


ctx_k = [torch.randn(CTX, 8, 128, device=dev).to(bf) for _ in range(5)]
ctx_v = [torch.randn(CTX, 8, 128, device=dev).to(bf) for _ in range(5)]


WL = 2047  # (non-causal sliding window: key j visible to the token at position p when j >= p - WL)


def attend(q, k, v, l):  # q [T, 32, 128]; k, v [T, 8, 128] -> [T, 4096]
    K = torch.cat([ctx_k[l], k]).float().repeat_interleave(4, 1)
    V = torch.cat([ctx_v[l], v]).float().repeat_interleave(4, 1)
    s = torch.einsum("thd,khd->htk", q.float(), K) * 128 ** -0.5
    j = torch.arange(CTX + T, device=dev)
    s = s.masked_fill((j[None, :] < pos[:, None] - WL)[None], float("-inf"))
    return torch.einsum("htk,khd->thd", s.softmax(-1), V).reshape(T, -1).to(ACT)


rel = lambda a, b: ((a.float() - b.float()).norm() / b.float().norm().clamp_min(1e-20)).item()


def reference():
  ref_q, RF = [], []
  res, x = emb, None
  for l, L in enumerate(layers):
      R = L.raw
      if l == 0:
          h = rms(emb, L.nin)
      else:
          h, res = add_rms(x, res, L.nin)
          RF[-1].update(res_next=res, h_next=h)
      ca = lin(h, R["ka"].to(bf)).view(T, 2, 2, -1)
      hc = conv(h, ca[:, 0], L.ba[0])
      q, k, v = lin(hc, W(R["q"])).view(T, 32, 128), lin(hc, W(R["k"])).view(T, 8, 128), lin(hc, W(R["v"])).view(T, 8, 128)
      q, k = rope(rms(q, L.qn)), rope(rms(k, L.kn))
      ref_q.append(q)
      at = attend(q, k, v, l)
      o = lin(at, W(R["o"]))
      a = conv(o, ca[:, 1], L.ba[1])
      h, res = add_rms(a, res, L.npa)
      cm = lin(h, R["km"].to(bf)).view(T, 2, 2, -1)
      hc = conv(h, cm[:, 0], L.bm[0])
      g, u = lin(hc, W(R["gate"])), lin(hc, W(R["up"]))
      act = (F.silu(g.float()) * u.float()).to(ACT)
      if l == 0:
          print("down operand |x| max per token:", act.float().abs().amax(-1)[:4].tolist())
      d = lin(act, W(R["down"]))
      x = conv(d, cm[:, 1], L.bm[1])
      RF.append(dict(at=at, o=o, a=a, hpost=h, cm=cm, act=act, d=d, x=x, ca=ca, k=k, v=v))
  ref_out, _ = add_rms(x, res, fnorm)
  return ref_q, RF, ref_out


ref_q, RF, ref_out = reference()
ACT = torch.float32
q32, _, out32 = reference()
ACT = bf
print('bf16 reference vs float32 reference: q', ' '.join(f'{rel(a, b):.2e}' for a, b in zip(ref_q, q32)), f' out {rel(ref_out, out32):.2e}')

# ---- the kernel
ATT = int(os.environ.get("ATT", "1"))  # (1: the attention in the kernel, over paged caches with the context)
st = gld.Step(layers, T, dev, eps=EPS, cs=cs, fnorm=fnorm, att=bool(ATT))
if ATT:
    BS = 16
    nblk = (CTX + T + BS - 1) // BS
    caches = []
    for l in range(5):
        kvc = torch.zeros(nblk * BS, 8, 256, dtype=bf, device=dev)
        kvc[:CTX, :, :128], kvc[:CTX, :, 128:] = ctx_k[l], ctx_v[l]
        caches.append(kvc.view(nblk, BS, 8, 256).permute(0, 2, 1, 3).contiguous())
    perm = torch.randperm(nblk, device=dev)  # (blocks anywhere: a shuffled table)
    caches = [c[torch.argsort(perm)].contiguous() for c in caches]
    bt = perm.to(torch.int32).contiguous()
    slots = (bt[pos // BS].long() * BS + pos % BS).contiguous()
    seq = torch.tensor([CTX + T], dtype=torch.int32, device=dev)
    st.bind(emb, pos, [(c, slots) for c in caches], bt=bt, seq=seq)
else:
    st.bind(emb, pos)


def cache_kv(l):  # the 16 tokens' K / V rows of layer l's cache -> [T, 8, 128] each
    c = caches[l][bt[pos // BS].long(), :, pos % BS]  # [T, 8, 256]
    return c[..., :128], c[..., 128:]


def run(check):
    if ATT:
        st.launch(0)
        for l in range(5):
            if check:
                torch.cuda.synchronize()
                kk, vv = cache_kv(l)
                print(f"layer {l}: q rel err {rel(st.q.view(T, 32, 128), ref_q[l]):.2e}  k {rel(kk, RF[l]['k']):.2e}  v {rel(vv, RF[l]['v']):.2e}")
            st.launch(l + 1)
            if check:
                torch.cuda.synchronize()
                kq = st.q.view(T, 32, 128) if False else None
                print(f"   attention {l}: rel err {rel(st.attn, RF[l]['at']):.2e}")
        return
    st.launch(0)
    for l in range(5):
        q = st.q.view(T, 32, 128)
        if check:
            print(f"layer {l}: q rel err {rel(q, ref_q[l]):.2e}")
        st.attn.copy_(attend(q, st.k[l].view(T, 8, 128), st.v[l].view(T, 8, 128), l))
        st.launch(l + 1)




def decode_b(buf, pinv):
    """A B operand [K / 256][B64] (64 columns: piece p, token t) with the pieces' 1 / scales pinv [64] -> [16, K] float."""
    st = buf.view(-1, 10240)
    ns = st.shape[0]
    n = torch.arange(64, device=dev)[:, None]
    bl = torch.arange(16, device=dev)[None]
    off = (n >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (n & 7) * 16 + (bl & 1) * 8  # [64, 16]: 8 bytes each
    soff = 8192 + (bl >> 2) * 512 + (n & 31) * 16 + (n >> 5) * 4 + (bl & 3)
    by = st[:, (off[..., None] + torch.arange(8, device=dev)).reshape(-1)].view(ns, 64, 16, 8)
    sc = st[:, soff.reshape(-1)].view(ns, 64, 16).view(torch.float8_e4m3fn).float()
    code = torch.stack([by & 15, by >> 4], -1).view(ns, 64, 16, 16).long()
    val = gld._E2M1.to(dev)[code & 7] * torch.where(code >= 8, -1.0, 1.0) * sc[..., None]
    val = val.view(ns, 4, 16, 256) * pinv.view(4, 16)[None, :, :, None]
    return val.sum(1).permute(1, 0, 2).reshape(16, ns * 256)


# launch by launch from the reference's attention outputs
if not ATT:
  st.launch(0)
  torch.cuda.synchronize()
  print(f"L0: k {rel(st.k[0].view(T, 8, 128), RF[0]['k']):.2e} v {rel(st.v[0].view(T, 8, 128), RF[0]['v']):.2e}")
  for l in range(4):
      st.attn.copy_(RF[l]["at"])
      st.launch(l + 1)
      torch.cuda.synchronize()
      Ln = layers[l + 1]
      hn, rr = add_rms(RF[l]["x"], None if False else torch.zeros_like(RF[l]["x"]), Ln.nin)  # (placeholder)
      Lc = layers[l]
      h2 = st.hn1
      cm = lin(h2, Lc.raw["km"].to(bf)).view(T, 2, 2, -1)
      hc = conv(h2, cm[:, 0], Lc.bm[0])
      g_, u_ = lin(hc, W(Lc.raw["gate"])), lin(hc, W(Lc.raw["up"]))
      act = (F.silu(g_.float()) * u_.float()).to(bf)
      pv = st.pinv.view(6, 128)
      print(f"   bkm {rel(decode_b(st.bkm, pv[1, :64])[:T], h2):.2e}  bgu {rel(decode_b(st.bgu, pv[2, :64])[:T], hc):.2e}  "
            f"bd {rel(decode_b(st.bd, pv[3, :64])[:T], act):.2e}  G {pv[2, 64].item():.3f}  pinvD {pv[3, :4].tolist()}")
      if l < 4:
          xk = conv(lin(act, W(Lc.raw["down"])), cm[:, 1], Lc.bm[1])
          print(f"   res {rel(st.h, RF[l]['res_next']):.2e}  hn2 {rel(st.hn2, RF[l]['h_next']):.2e}  x(from kernel act) vs ref x {rel(xk, RF[l]['x']):.2e}")
      print(f"L{l + 1}: hn1 {rel(st.hn1, RF[l]['hpost']):.2e}  dka {rel(st.dka.view(T, 2, -1), RF[l]['ca'][:, 1].float()):.2e}  "
            f"q {rel(st.q.view(T, 32, 128), ref_q[l + 1]):.2e}  k {rel(st.k[l + 1].view(T, 8, 128), RF[l + 1]['k']):.2e}")
for rep in range(3):
    run(rep == 0)
    torch.cuda.synchronize()
    print(f"run {rep}: vs float32 reference: out {rel(st.out, out32):.2e}")
    print(f"run {rep}: out rel err {rel(st.out, ref_out):.2e}  (max abs {(st.out.float() - ref_out.float()).abs().max().item():.3e})")
print("G maxima:", [round(L.gm.item(), 3) for L in layers])
print("counters left", int(st.cnt.abs().sum()), " sums left", int(sum(int(getattr(st, n).ne(0).sum()) for n in "yo ykm yg yd yka yq".split())))

# ---- time: the 6 launches back to back in a graph (no attention between)
g = torch.cuda.CUDAGraph()
s = torch.cuda.Stream()
with torch.cuda.stream(s):
    for _ in range(2):
        for i in range(6):
            st.launch(i)
    torch.cuda.synchronize()
    with torch.cuda.graph(g, stream=s):
        for i in range(6):
            st.launch(i)
for _ in range(5):
    g.replay()
torch.cuda.synchronize()
n = 50
e0, e1 = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
e0.record()
for _ in range(n):
    g.replay()
e1.record()
torch.cuda.synchronize()
print(f"6 launches: {e0.elapsed_time(e1) / n * 1e3:.1f} us per step")
for i in range(6):
    g1 = torch.cuda.CUDAGraph()
    with torch.cuda.stream(s):
        with torch.cuda.graph(g1, stream=s):
            for _ in range(10):
                st.launch(i)
    g1.replay()
    torch.cuda.synchronize()
    e0.record()
    for _ in range(10):
        g1.replay()
    e1.record()
    torch.cuda.synchronize()
    print(f"launch {i}: {e0.elapsed_time(e1) / 100 * 1e3:.1f} us")
print("counters left", int(st.cnt.abs().sum()))
# ---- timeline of a mid launch: per step, when (us after the first CTA's start) the last token CTA finished it / the last streaming CTA
# had its operand, issued its products, put out its sums
prof = torch.zeros(st.nc * 96, dtype=torch.int64, device=dev)
names = ["N0", "AO", "GO", "N1", "GKM", "C0", "GU", "GD", "N2", "GKA", "C1", "GQ"]
for i in (0, 2, 5):
    a = st.args[i]
    a.prof = prof.data_ptr()
    rows = []
    for rep in range(20):
        prof.zero_()
        st.launch(i - 1 if i > 0 else 5)
        st.launch(i)
        torch.cuda.synchronize()
        pr = prof.view(st.nc, 96).clone()
        p = prof.view(st.nc, 96).double()
        p[:, 80:84] = torch.nan
        p = torch.where(p > 0, p, torch.nan)
        t0 = p[:, 0].nan_to_num(float("inf")).min()
        q = (p - t0) / 1e3
        q[:, 80] = (pr[:, 80].double() - t0) / 1e3
        q[:, 82] = (pr[:, 82].double() - t0) / 1e3
        q[:, 81] = pr[:, 81].double()
        q[:, 83] = pr[:, 83].double()
        rows.append(q)
    a.prof = None
    r = torch.stack(rows).nanmedian(0).values
    sv, sm = r[:16], r[16:]
    print(f"launch {i}: end {sm[:, 37].nan_to_num(-1).max().item():.1f}  streaming start {sm[:, 0].nan_to_num(1e9).min().item():.1f}..{sm[:, 0].nan_to_num(-1).max().item():.1f}")
    if i == 2 and ATT:
        ag = gld.lib().grid
        for k, nm in ((85, "after_prev"), (89, "rows in"), (86, "products"), (87, "group done"), (88, "operand out")):
            print(f"   attention {nm}: median {sm[:ag, k].nanmedian().item():.1f} max {sm[:ag, k].nan_to_num(-1).max().item():.1f}")
    if i == 2:
        for j, nm in enumerate(["N1", "C0", "N2", "C1"]):
            print(f"   {nm} sub-steps (max over token CTAs):", " ".join(f"{sv[:, 40 + 6 * j + k].nan_to_num(-1).max().item():.1f}" for k in range(6)))
    if i == 2:
        print("   take16 first land N1 %.1f rounds max %d   N2 %.1f rounds max %d" % (sv[:16, 80].max().item(), sv[:16, 81].max().item(), sv[:16, 82].max().item(), sv[:16, 83].max().item()))
        print("   N1 rounds per token", sv[:16, 81].tolist(), " N2", sv[:16, 83].tolist())
    for s_, o in enumerate(a.ops[:a.nops]):
        n = names[o[0]]
        if o[0] in (2, 4, 6, 7, 9, 11):
            q = lambda k: sm[:, k].nan_to_num(-1)
            print(f"   {n:4s} operand {q(1 + s_).max().item():6.1f} (median {sm[:, 1 + s_].nanmedian().item():6.1f})  issued {q(13 + s_).max().item():6.1f} (median {sm[:, 13 + s_].nanmedian().item():6.1f})  sums {q(25 + s_).max().item():6.1f}  mma done (last seg) {q(40 + s_).max().item():6.1f}  tmem read {q(52 + s_).max().item():6.1f}")
            dd = lambda k1, k0: (sm[:, k1] - sm[:, k0])
            print(f"        per CTA: operand->issued median {dd(13 + s_, 1 + s_).nanmedian().item():.2f}  issued->mma done median {dd(40 + s_, 13 + s_).nanmedian().item():.2f} max {dd(40 + s_, 13 + s_).nan_to_num(-1).max().item():.2f}  tmem->sums median {dd(25 + s_, 52 + s_).nanmedian().item():.2f} max {dd(25 + s_, 52 + s_).nan_to_num(-1).max().item():.2f}")
            if o[0] == 11:
                print(f"   {n:4s} finished {sv[:, 1 + s_].nan_to_num(-1).max().item():6.1f}")
        else:
            print(f"   {n:4s} done {sv[:, 1 + s_].nan_to_num(-1).max().item():6.1f} (first {sv[:, 1 + s_].nan_to_num(1e9).min().item():6.1f})")
