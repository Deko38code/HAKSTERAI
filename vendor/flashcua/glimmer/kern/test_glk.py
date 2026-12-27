"""glk.cu: one decode layer step (attention output of layer 0 -> attention inputs of layer 1) against torch, then its speed."""
import ctypes as C, math, os, torch
D = "cuda"; torch.manual_seed(0)
lib = C.CDLL(os.environ["K_LIB"])
H, FF, NH, NKV, HD = 6656, 19968, 32, 2, 128
QD, QKVG = NH * HD, 2 * NH * HD + 2 * NKV * HD
T = int(os.environ.get("TOK", "16")); EPS = 1e-6
E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D)
N0, QO, GO, N1, GU, GD, N2, GQ = range(8)
P = C.c_void_p


class Lay(C.Structure):
    _fields_ = [(n, P) for n in "wo wgu wd wq so sgu sd sq npa npf npo nin kc vc aux".split()] + [("gu_gs", C.c_float), ("d_gs", C.c_float), ("rope", C.c_int)]


class Args(C.Structure):
    _fields_ = [("lay", Lay * 2), ("nops", C.c_int), ("T", C.c_int), ("ops", (C.c_int * 3) * 8)] + [(n, P) for n in "attn emb gate h out q fnorm qn kn cs pos slot".split()] + \
               [("kv_sb", C.c_int64), ("kv_sp", C.c_int64), ("kv_sh", C.c_int64), ("kv_bs", C.c_int), ("eps", C.c_float), ("peps", C.c_float)] + \
               [(n, P) for n in "yo yg yd yq pinv bo bgu bd bq cnt prof".split()] + \
               [("at_kv", P), ("at_bt", P), ("at_seq", P), ("at_wl", C.c_int), ("at_scale", C.c_float), ("at_part", P), ("at_ml", P)]


sz = (C.c_int * 8)(); lib.glk_sizes(sz)
assert sz[0] == C.sizeof(Args) and sz[1] == C.sizeof(Lay), (list(sz), C.sizeof(Args), C.sizeof(Lay))
NCNT, B16, B64, NSV = sz[2], sz[4], sz[5], sz[6]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
print('L2 bytes', torch.cuda.get_device_properties(0).L2_cache_size)
ptr = lambda x: x.data_ptr() if x is not None else None


def fp4(x):  # nearest e2m1 code (4 bits) of x (|x| <= 6)
    c = (x.abs()[..., None] - E2).abs().argmin(-1)
    return c | ((x < 0) & (c > 0)).long() << 3


def nvfp4(w):  # weights -> codes [M, K/2], e4m3 scales [M, K/16], global scale, dequantized
    m, k = w.shape; g = w.abs().max().item() / (6 * 448)
    x = w.float().view(m, k // 16, 16) / g; sc = (x.abs().amax(-1) / 6).to(torch.float8_e4m3fn); sv = sc.float()[..., None]
    c = fp4(torch.where(sv > 0, x / sv, 0)); val = E2[c & 7] * (1 - 2 * (c >> 3)).float() * sv * g
    c = c.to(torch.uint8).view(m, k)
    return c[:, 0::2] | (c[:, 1::2] << 4), sc.view(torch.uint8), g, val.view(m, k)


def pack_w(q, sc):
    n, k = q.shape
    a = q.reshape(n // 128, 16, 8, k // 128, 4, 2, 16).permute(0, 3, 4, 1, 5, 2, 6).reshape(n // 128, k // 128, 16384)
    b = sc.reshape(n // 128, 4, 32, k // 128, 4, 4).permute(0, 3, 4, 2, 1, 5).reshape(n // 128, k // 128, 2048)
    return torch.cat([a, b], -1).contiguous()


def weight(m, k, s=0.02, inter=False):
    w = torch.randn(m, k, device=D) * s
    q, sc, g, val = nvfp4(w)
    if inter:  # gate_up: tiles of 64 gate rows and the same 64 up rows
        idx = torch.arange(m, device=D).view(2, m // 128, 64).permute(1, 0, 2).reshape(-1)
        q, sc = q[idx], sc[idx]
    return pack_w(q, sc), g, val


def nvq(x, gs):  # vLLM's NVFP4 quantization with a static scale, dequantized
    xb = x.view(x.shape[0], -1, 16); sc = (xb.abs().amax(-1, keepdim=True) * gs / 6).to(torch.float8_e4m3fn).float()
    inv = torch.where(sc > 0, gs / sc, 0); c = fp4((xb * inv).clamp(-6, 6))
    return (E2[c & 7] * (1 - 2 * (c >> 3)).float() * sc / gs).view_as(x)


bf = lambda x: x.to(torch.bfloat16).float()
rms = lambda x, w: bf(x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + EPS) * (1 + w.float()))


def rope(x, pos, cs):  # [T, heads, 128] neox
    c, s = cs[pos][:, None, :64], cs[pos][:, None, 64:]
    u, v = x[..., :64], x[..., 64:]
    return torch.cat([u * c - v * s, v * c + u * s], -1)


def layer_pair():
    """layer A: o, gate_up, down and its norms; layer B: qkvg and its input norm"""
    A, B = {}, {}
    A["wo"], A["go"], A["Wo"] = weight(H, QD)
    A["wgu"], A["ggu"], A["Wgu"] = weight(2 * FF, H, inter=True)
    A["wd"], A["gd"], A["Wd"] = weight(H, FF)
    B["wq"], B["gq"], B["Wq"] = weight(QKVG, H)
    for d, n in ((A, "npa"), (A, "npf"), (A, "npo"), (B, "nin")): d[n] = (0.2 * torch.randn(H, device=D)).bfloat16()
    return A, B


def reference(A, B, attn, gate, h, pos, cs, qn, kn, rope_on):
    z = bf(bf(torch.sigmoid(bf(gate))) * attn.float())
    o = bf(z @ A["Wo"].t())
    h1 = bf(h.float() + rms(o, A["npa"]))
    y = rms(h1, A["npf"]); gs_gu = 448 * 6 / y.abs().max().item()
    gu = bf(nvq(y, gs_gu) @ A["Wgu"].t()); g, u = gu[:, :FF], gu[:, FF:]
    act = g * torch.sigmoid(g) * u; gs_d = 448 * 6 / act.abs().max().item()
    d = bf(nvq(act, gs_d) @ A["Wd"].t())
    h2 = bf(h1 + rms(d, A["npo"]))
    y2 = rms(h2, B["nin"])
    qkvg = bf(y2 @ B["Wq"].t())
    q, k, v, g2 = qkvg.split([QD, NKV * HD, NKV * HD, QD], -1)
    hn = lambda x, w: x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + EPS) * w
    q, k = hn(q.view(T, NH, HD), qn), hn(k.view(T, NKV, HD), kn)
    if rope_on: q, k = rope(q, pos, cs), rope(k, pos, cs)
    dn = bf(act @ A["Wd"].t()); hn_ = bf(h1 + rms(dn, A["npo"]))  # no activation quantization in the MLP
    return dict(h=h2, q=q.reshape(T, QD), k=k, v=v.view(T, NKV, HD), gate=g2, o=o, h1=h1, yq=nvq(y, gs_gu), aq=nvq(act, gs_d), act=act, h_noq=hn_, d=d), gs_gu, gs_d


class Bufs:
    def __init__(s):
        z = lambda *sh, dt=torch.float32: torch.zeros(*sh, dtype=dt, device=D)
        s.yo, s.yg, s.yd, s.yq, s.pinv = z(16, H, dt=torch.int64), z(16, 2 * FF, dt=torch.int64), z(16, H, dt=torch.int64), z(16, QKVG, dt=torch.int64), z(128)
        s.bo, s.bgu, s.bd, s.bq = z(QD // 256 * B64, dt=torch.uint8), z(H // 256 * B16, dt=torch.uint8), z(FF // 256 * B16, dt=torch.uint8), z(H // 256 * B64, dt=torch.uint8)
        s.cnt = z(NCNT, dt=torch.int32)
        s.q, s.out = z(16, QD, dt=torch.bfloat16), z(16, H, dt=torch.bfloat16)


def mk_lays(A, B, gs_gu, gs_d, kc, vc, rope_on):
    keep = []
    def rows(g, m, scale=1.0):
        t = torch.full((m,), g * scale, device=D); keep.append(t); return ptr(t)
    la = Lay(wo=ptr(A["wo"]), wgu=ptr(A["wgu"]), wd=ptr(A["wd"]), so=rows(A["go"], H), sgu=rows(A["ggu"], 2 * FF, 1 / gs_gu), sd=rows(A["gd"], H, 1 / gs_d),
             npa=ptr(A["npa"]), npf=ptr(A["npf"]), npo=ptr(A["npo"]), gu_gs=gs_gu, d_gs=gs_d)
    lb = Lay(wq=ptr(B["wq"]), sq=rows(B["gq"], QKVG), nin=ptr(B["nin"]), kc=ptr(kc), vc=ptr(vc), rope=int(rope_on))
    return (la, lb), keep


def mk_args(lays, ops, bufs, attn, gate, h, pos, slot, cs, qn, kn, kc):
    a = Args(lay=(Lay * 2)(*lays), nops=len(ops), T=T, attn=ptr(attn), gate=ptr(gate), h=ptr(h), out=ptr(bufs.out), q=ptr(bufs.q), qn=ptr(qn), kn=ptr(kn), cs=ptr(cs),
             pos=ptr(pos), slot=ptr(slot), kv_sb=kc.stride(0), kv_sp=kc.stride(1), kv_sh=kc.stride(2), kv_bs=kc.shape[1], eps=EPS, peps=EPS)
    for i, o in enumerate(ops):
        for j, v in enumerate(o): a.ops[i][j] = v
    for n in "yo yg yd yq pinv bo bgu bd bq cnt".split(): setattr(a, n, ptr(getattr(bufs, n)))
    return a


def dec16(B, K, gs):  # a B16 operand [K / 256][B16] -> [16, K] values
    st = B.view(K // 256, B16).long(); out = torch.zeros(16, K, device=D)
    tt = torch.arange(16, device=D); 
    for bl in range(16):
        off = (tt >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (tt & 7) * 16 + (bl & 1) * 8
        by = st[:, off[:, None] + torch.arange(8, device=D)]          # [S, 16 t, 8]
        c = torch.stack([by & 15, by >> 4], -1).view(K // 256, 16, 16)
        sc = st[:, 2048 + (bl >> 2) * 512 + (tt & 31) * 16 + (tt >> 5) * 4 + (bl & 3)].to(torch.uint8).view(torch.float8_e4m3fn).float()
        v = E2[c & 7] * (1 - 2 * (c >> 3)).float() * sc[..., None] / gs
        for s_ in range(K // 256): out[:, s_ * 256 + bl * 16: s_ * 256 + bl * 16 + 16] = v[s_]
    return out


def dec64(B, K, pinv):  # a B64 operand [K / 256][B64] (4 pieces of 16 tokens) -> [16, K] values (sum of the pieces)
    st = B.view(K // 256, B64).long(); out = torch.zeros(16, K, device=D)
    nn = torch.arange(64, device=D)
    for bl in range(16):
        off = (nn >> 3) * 1024 + (bl >> 2) * 256 + ((bl >> 1) & 1) * 128 + (nn & 7) * 16 + (bl & 1) * 8
        by = st[:, off[:, None] + torch.arange(8, device=D)]          # [S, 64 n, 8]
        c = torch.stack([by & 15, by >> 4], -1).view(K // 256, 64, 16)
        sc = st[:, 8192 + (bl >> 2) * 512 + (nn & 31) * 16 + (nn >> 5) * 4 + (bl & 3)].to(torch.uint8).view(torch.float8_e4m3fn).float()
        v = E2[c & 7] * (1 - 2 * (c >> 3)).float() * sc[..., None] * pinv[None, :, None]   # [S, 64, 16]
        v = v.view(K // 256, 4, 16, 16).sum(1)
        for s_ in range(K // 256): out[:, s_ * 256 + bl * 16: s_ * 256 + bl * 16 + 16] = v[s_]
    return out
def run(a, stream=None):
    r = lib.glk_run(C.byref(a), SMS, P((stream or torch.cuda.current_stream()).cuda_stream))
    assert r == 0, r


OPS = [(QO, 0, 0), (GO, 0, 0), (N1, 0, 0), (GU, 0, 0), (GD, 0, 0), (N2, 0, 0), (GQ, 1, 0)]
rel = lambda x, r: ((x.float() - r).norm() / r.norm()).item()

# ---- correctness
for rope_on in (1, 0):
    A, B = layer_pair()
    attn = (torch.randn(T, QD, device=D) * 0.5).bfloat16(); gate = bf(torch.randn(T, QD, device=D) * 2)
    h0 = (torch.randn(T, H, device=D) * 3).bfloat16()
    pos = torch.arange(T, device=D) + 1000; slot = torch.arange(T, device=D) + 37
    inv = 1.0 / (1e6 ** (torch.arange(0, HD, 2, device=D).float() / HD)); fr = torch.arange(4096, device=D).float()[:, None] * inv
    cs = torch.cat([fr.cos(), fr.sin()], -1).contiguous()
    qn, kn = torch.full((HD,), 3.87, device=D), torch.ones(HD, device=D)
    kc, vc = torch.zeros(8, 16, NKV, HD, dtype=torch.bfloat16, device=D), torch.zeros(8, 16, NKV, HD, dtype=torch.bfloat16, device=D)
    ref, gs_gu, gs_d = reference(A, B, attn, gate, h0, pos, cs, qn, kn, rope_on)
    lays, keep = mk_lays(A, B, gs_gu, gs_d, kc, vc, rope_on)
    bufs = Bufs(); h = h0.clone(); g = gate.clone()
    a = mk_args(lays, OPS, bufs, attn, g, h, pos, slot, cs, qn, kn, kc)
    run(a); torch.cuda.synchronize()
    kv = lambda c: c.view(-1, NKV, HD)[slot]
    print(f"rope={rope_on} T={T}: h {rel(h, ref['h']):.2e}  q {rel(bufs.q[:T], ref['q']):.2e}  k {rel(kv(kc), ref['k']):.2e}  v {rel(kv(vc), ref['v']):.2e}"
          f"  gate {rel(g, ref['gate']):.2e}   | sums left {bufs.yo.abs().sum().item() + bufs.yg.abs().sum().item() + bufs.yd.abs().sum().item() + bufs.yq.abs().sum().item():.1f}"
          f" counters left {bufs.cnt.abs().sum().item()}", flush=True)
    for ops, key in (([(QO, 0, 0), (GO, 0, 0), (N1, 0, 0)], "h1"), (OPS[:-1], "h")):
        hh = h0.clone(); a = mk_args(lays, ops, bufs, attn, gate.clone(), hh, pos, slot, cs, qn, kn, kc); run(a); torch.cuda.synchronize()
        print(f"   steps {[o[0] for o in ops]}: h vs ref {key} {rel(hh, ref[key]):.2e}", flush=True)
        if key == "h1":
            yk = dec16(bufs.bgu, H, gs_gu)[:T]
            print(f"     gate_up operand: rel {rel(yk, ref['yq']):.2e}, codes differing {(yk != ref['yq']).float().mean().item():.2e}", flush=True)
        else:
            ak = dec16(bufs.bd, FF, gs_d)[:T]
            print(f"     down operand: rel {rel(ak, ref['aq']):.2e}, values differing {(ak != ref['aq']).float().mean().item():.2e}; vs unquantized: kernel {rel(ak, ref['act']):.2e} ref {rel(ref['aq'], ref['act']):.2e}", flush=True)
            print(f"     h vs no-activation-quant h: kernel {rel(hh, ref['h_noq']):.2e}  reference {rel(ref['h'], ref['h_noq']):.2e}", flush=True)
    # second run from the same inputs: same result (the scratch state is back to zero)
    h2 = h0.clone(); g2 = gate.clone(); a = mk_args(lays, OPS, bufs, attn, g2, h2, pos, slot, cs, qn, kn, kc); run(a); torch.cuda.synchronize()
    print(f"   again: h {rel(h2, ref['h']):.2e}  max|h - h_first| {(h2.float() - h.float()).abs().max().item():.3e}", flush=True)
    # the last launch: the final norm (float32 w, x w)
    fw = 1 + 0.3 * torch.randn(H, device=D); hf = h0.clone()
    a = mk_args(lays, OPS[:-2] + [(N2, 0, 1)], bufs, attn, gate.clone(), hf, pos, slot, cs, qn, kn, kc); a.fnorm = ptr(fw); run(a); torch.cuda.synchronize()
    fref = bf(ref['h'] * torch.rsqrt(ref['h'].pow(2).mean(-1, keepdim=True) + EPS) * fw)
    print(f"   last N2: h {rel(hf, ref['h']):.2e}  out vs final norm of ref h {rel(bufs.out[:T], fref):.2e}  counters left {bufs.cnt.abs().sum().item()}", flush=True)
    # the first launch: the embedding's weightless norm, layer B's input norm and q / k / v / gate
    e = (torch.randn(T, H, device=D) * 0.03).bfloat16(); he = h0.clone(); ge = gate.clone(); kc.zero_(), vc.zero_()
    a = mk_args(lays, [(N0, 1, 1), (GQ, 1, 0)], bufs, attn, ge, he, pos, slot, cs, qn, kn, kc); a.emb = ptr(e); run(a); torch.cuda.synchronize()
    he_ref = bf(e.float() * torch.rsqrt(e.float().pow(2).mean(-1, keepdim=True) + EPS))
    q, k, v, g2 = bf(rms(he_ref, B["nin"]) @ B["Wq"].t()).split([QD, NKV * HD, NKV * HD, QD], -1)
    hn = lambda x, w: x * torch.rsqrt(x.pow(2).mean(-1, keepdim=True) + EPS) * w
    q, k = hn(q.view(T, NH, HD), qn), hn(k.view(T, NKV, HD), kn)
    if rope_on: q, k = rope(q, pos, cs), rope(k, pos, cs)
    print(f"   N0 + embedding norm: h {rel(he, he_ref):.2e}  q {rel(bufs.q[:T], q.reshape(T, QD)):.2e}  k {rel(kv(kc), k):.2e}  v {rel(kv(vc), v.view(T, NKV, HD)):.2e}"
          f"  gate {rel(ge, g2):.2e}  counters left {bufs.cnt.abs().sum().item()}", flush=True)
    del A, B, keep

# ---- the last layer's attention first (ATT=1): a paged cache [blocks, NKV, 16, K | V], one request of SEQ positions (the 16 new last)
ATT = os.environ.get("ATT")
if ATT:
    SEQ, WL, SC = int(os.environ.get("SEQ", "3000")), 2047, 0.0884
    CA = (torch.randn(512, NKV, 16, 2 * HD, device=D)).bfloat16(); CB = torch.zeros_like(CA)
    btA = torch.randperm(512, device=D)[:(SEQ + 15) // 16].int(); seqA = torch.tensor([SEQ], dtype=torch.int32, device=D)
    posA = torch.arange(T, device=D) + SEQ - T; slotA = btA[posA // 16].long() * 16 + posA % 16
    partA = torch.zeros(8 * sz[7] * 64 * HD, device=D); mlA = torch.zeros(8 * sz[7] * 64 * 2, device=D)
def att_patch(a):
    if ATT:
        a.kv_sb, a.kv_sh, a.kv_sp, a.kv_bs = CA.stride(0), CA.stride(1), CA.stride(2), CA.shape[2]
        a.lay[1].kc, a.lay[1].vc, a.slot, a.pos = ptr(CB), ptr(CB) + HD * 2, ptr(slotA), ptr(posA)
        a.at_kv, a.at_bt, a.at_seq, a.at_wl, a.at_scale, a.at_part, a.at_ml = ptr(CA), ptr(btA), ptr(seqA), WL, SC * 1.4426950408889634, ptr(partA), ptr(mlA)
    return a
if ATT:
    A, B = layer_pair()
    lays, keep = mk_lays(A, B, 100.0, 100.0, kc, vc, 1)
    qin = torch.randn(T, QD, device=D).bfloat16(); ao = torch.zeros(T, QD, dtype=torch.bfloat16, device=D)
    keys = torch.arange(SEQ, device=D); blk = btA[keys // 16].long(); off = keys % 16
    K, V = CA[blk, :, off, :HD].float(), CA[blk, :, off, HD:].float()  # [SEQ, NKV, HD]
    ref = torch.zeros(T, NH, HD, device=D); qf = qin.view(T, NH, HD).float(); hk = torch.arange(NH, device=D) // (NH // NKV)
    for t in range(T):
        p = SEQ - T + t; lo = max(0, p - WL)
        sc = torch.einsum("hd,nhd->hn", qf[t], K[lo:p + 1][:, hk]) * SC
        ref[t] = torch.einsum("hn,nhd->hd", sc.softmax(-1), V[lo:p + 1][:, hk])
    for it in range(2):
        bufs = Bufs(); bufs.q.copy_(qin); ao.zero_(); hA = h0.clone()
        a = att_patch(mk_args(lays, OPS, bufs, ao, gate.clone(), hA, pos, slot, cs, qn, kn, kc)); run(a); torch.cuda.synchronize()
        print(f"attention (SEQ {SEQ}, window {WL}): out vs reference {rel(ao.view(T, NH, HD), ref):.2e}  max abs err {(ao.view(T, NH, HD).float() - ref).abs().max().item():.2e}"
              f"  counters left {bufs.cnt.abs().sum().item()}", flush=True)
    bufs2 = Bufs(); hB = h0.clone()  # the same step with this attention output as its input, unfused
    run(mk_args(lays, OPS, bufs2, ao.clone(), gate.clone(), hB, pos, slot, cs, qn, kn, kc)); torch.cuda.synchronize()
    print(f"  fused vs unfused step on the same attention: h {rel(hA, hB):.2e}  q {rel(bufs.q, bufs2.q):.2e}  counters left {bufs2.cnt.abs().sum().item()}", flush=True)
    print("    h error per token:", " ".join(f"{rel(hA[t], hB[t]):.1e}" for t in range(T)), flush=True)
    bufs = Bufs(); bufs.q.copy_(qin); hA = h0.clone(); ao2 = torch.zeros_like(ao)
    run(att_patch(mk_args(lays, OPS[:3], bufs, ao2, gate.clone(), hA, pos, slot, cs, qn, kn, kc))); torch.cuda.synchronize()
    bufs2 = Bufs(); hB = h0.clone()
    run(mk_args(lays, OPS[:3], bufs2, ao2.clone(), gate.clone(), hB, pos, slot, cs, qn, kn, kc)); torch.cuda.synchronize()
    print(f"  steps QO GO N1 only, fused vs unfused: h1 {rel(hA, hB):.2e}  (h1 - h0) {rel(hA.float() - h0.float(), hB.float() - h0.float()):.2e}"
          f"  counters left {bufs.cnt.abs().sum().item()} {bufs2.cnt.abs().sum().item()}", flush=True)
    oA, oB = dec64(bufs.bo, QD, bufs.pinv[:64]), dec64(bufs2.bo, QD, bufs2.pinv[:64])
    xr = (torch.sigmoid(gate.float().bfloat16().float()).bfloat16().float() * ao.float()).bfloat16().float()
    print(f"  o_proj operand: fused vs unfused {rel(oA, oB):.2e}  fused vs sigmoid(gate) attn {rel(oA, xr):.2e}  unfused vs it {rel(oB, xr):.2e}"
          f"  worst (token, feature) {divmod(int((oA - oB).abs().argmax()), QD)}  pinv {bufs.pinv[:64:16].tolist()} {bufs2.pinv[:64:16].tolist()}", flush=True)
    del A, B, keep

# ---- speed: NL distinct layers' weights in turn, one launch per layer, in a CUDA graph
NL = 3
sets = []
for _ in range(NL):
    A, B = layer_pair()
    for d in (A, B):
        for k in [k for k in d if k[0] == "W"]: del d[k]
    sets.append((A, B))
torch.cuda.empty_cache()
bufs = Bufs(); h = h0.clone(); g = gate.clone()
argl = []
for A, B in sets:
    lays, keep = mk_lays(A, B, 100.0, 100.0, kc, vc, 1)
    argl.append((att_patch(mk_args(lays, OPS, bufs, attn, g, h, pos, slot, cs, qn, kn, kc)), lays, keep))
s = torch.cuda.Stream(); R = 30
with torch.cuda.stream(s):
    for x in argl: run(x[0], s)
    torch.cuda.synchronize()
    gr = torch.cuda.CUDAGraph()
    with torch.cuda.graph(gr, stream=s):
        for i in range(R): run(argl[i % NL][0], s)
def timed(ops, name):
    for b in (bufs.yo, bufs.yg, bufs.yd, bufs.yq): b.zero_()  # (a product without its reader leaves its sums behind)
    al = [mk_args(x[1], ops, bufs, attn, g, h, pos, slot, cs, qn, kn, kc) for x in argl]
    with torch.cuda.stream(s):
        for x in al: run(x, s)
        torch.cuda.synchronize()
        gg = torch.cuda.CUDAGraph()
        with torch.cuda.graph(gg, stream=s):
            for i in range(R): run(al[i % NL], s)
    for _ in range(3):
        e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True); e0.record(); gg.replay(); e1.record(); torch.cuda.synchronize()
    rt = (C.c_int * 4)(); lib.glk_retries(rt)
    print(f"  {name:28s} {e0.elapsed_time(e1) * 1e3 / R:8.2f} us", list(rt) if rt[3] else "", flush=True)
if os.environ.get("DBG"):
    import time
    lib.glk_dbg.argtypes = [C.c_void_p]
    live = torch.zeros(SMS * 32, dtype=torch.int32, pin_memory=True); lib.glk_live(C.c_void_p(live.data_ptr()))
    def settle(what):
        ev = torch.cuda.Event(); ev.record(s); t0 = time.time()
        while not ev.query() and time.time() - t0 < 20: time.sleep(0.5)
        if ev.query(): print("  DBG", what, "done", flush=True); return
        time.sleep(2); lv = live.clone().view(SMS, 16, 2); tmax = int(lv[:, :, 1].max())
        import collections
        cnt = collections.Counter(); ex = collections.defaultdict(list)
        for c in range(SMS):
            for w in range(16):
                v = int(lv[c, w, 0]) & 0xffffffff
                if v: cnt[v >> 20] += 1; ex[v >> 20].append((c, w, v & 0xfffff, tmax - int(lv[c, w, 1])))
        print("  DBG", what, "HUNG; sites:", dict(cnt), flush=True)
        for k in sorted(ex): 
            print("   site", k, len(ex[k]), ex[k][:24], flush=True)
        os._exit(3)
    for ops, name in (([(GO, 0, 0), (GU, 0, 0), (GD, 0, 0), (GQ, 1, 0)], "4 products, no deps"), (OPS, "full step")):
        for b in (bufs.yo, bufs.yg, bufs.yd, bufs.yq): b.zero_()
        al = [mk_args(x[1], ops, bufs, attn, g, h, pos, slot, cs, qn, kn, kc) for x in argl]
        dbg = (C.c_uint * 64)(); lib.glk_dbg(dbg)
        with torch.cuda.stream(s):
            for i in range(60): run(al[i % NL], s)
        settle(name + " eager")
        with torch.cuda.stream(s):
            gg = torch.cuda.CUDAGraph()
            with torch.cuda.graph(gg, stream=s):
                for i in range(R): run(al[i % NL], s)
        settle(name + " captured")
        with torch.cuda.stream(s):
            for _ in range(3): gg.replay()
        settle(name + " replayed")
        torch.cuda.synchronize(); lib.glk_dbg(dbg)
        print("  DBG", name, ": notes", dbg[0], [tuple(dbg[1 + 4 * k:5 + 4 * k]) for k in range(min(dbg[0], 15))], flush=True)
    raise SystemExit
for ops, name in (([(GO, 0, 0)], "o only"), ([(GU, 0, 0)], "gate_up only"), ([(GD, 0, 0)], "down only"), ([(GQ, 1, 0)], "qkvg only"),
                  ([(GO, 0, 0), (GU, 0, 0), (GD, 0, 0), (GQ, 1, 0)], "4 products, no deps"), ([(GU, 0, 0), (GD, 0, 0)], "gate_up -> down"),
                  ([(QO, 0, 0), (GO, 0, 0)], "QO -> o"), ([(QO, 0, 0), (GO, 0, 0), (N1, 0, 0)], "QO -> o -> N1"), (OPS, "full step")):
    if os.environ.get("ONLY") and name not in os.environ["ONLY"].split(";"): continue
    timed(ops, name)
_xb = torch.randn(H, device=D).bfloat16(); _B = torch.zeros(H // 256 * 16384, dtype=torch.uint8, device=D); _pi = torch.zeros(128, device=D)
_w = (torch.randn(H, device=D) * 0.1).bfloat16(); _o = torch.zeros(4, dtype=torch.int64, device=D)
for _ in range(3): lib.glk_pbench(C.c_void_p(_xb.data_ptr()), C.c_void_p(_B.data_ptr()), C.c_void_p(_pi.data_ptr()), C.c_void_p(_w.data_ptr()), C.c_void_p(_o.data_ptr()))
print("  isolated (idle GPU, one CTA), cycles each: bred %d, norm %d, pieces %d, nv16 %d" % tuple(_o.tolist()))
prof = torch.zeros(SMS * 104, dtype=torch.int64, device=D)
a = att_patch(mk_args(argl[0][1], OPS, bufs, attn, g, h, pos, slot, cs, qn, kn, kc)); a.prof = prof.data_ptr()
for _ in range(2): run(a)
torch.cuda.synchronize(); rt = (C.c_int * 4)(); lib.glk_retries(rt)
run(a); torch.cuda.synchronize()
pa = prof.cpu().double(); p = pa[:SMS * 40].view(SMS, 40); t0 = p[:, 0].min(); p = (p - t0) / 1e3
p2 = pa[SMS * 40:].view(SMS, 64); p2 = torch.where(p2 > 0, (p2 - t0) / 1e3, torch.nan)
fmt = lambda v: "  ".join("%7.2f" % x for x in v.tolist())
for s_, nm, labels in ((0, "QO", "loaded, pieces, B written+bar"), (2, "N1", "sums taken, norm1, norm2, B written+bar"), (5, "N2", "sums taken, norm1, norm2, B written+bar")):
    print(f"  {nm} detail ({labels}), CTA 0 / 7 / 15:", fmt(p2[0, 4 * s_:4 * s_ + 4]), "|", fmt(p2[7, 4 * s_:4 * s_ + 4]), "|", fmt(p2[15, 4 * s_:4 * s_ + 4]))
print("  N1 / N2 watch done (CTA 0 / 7 / 15):", fmt(p2[[0, 7, 15], 24]), "|", fmt(p2[[0, 7, 15], 25]))
print("  N1 / N2 signal issued (CTAs 0..15):", fmt(p2[:16, 30]), "|", fmt(p2[:16, 31]))
o1 = p[NSV:, 1 + 4 * 3]; o2 = p[NSV:, 1 + 4 * 6]
print("  GU / GQ operand seen quantiles:", fmt(torch.quantile(o1, torch.tensor([0, .5, 1.0], dtype=torch.float64))), "|", fmt(torch.quantile(o2, torch.tensor([0, .5, 1.0], dtype=torch.float64))))
for c in (NSV, NSV + 50, SMS - 1):
    print(f"  CTA {c} gate_up fins (start, watched, loaded, computed, written, signaled) workers 0..4:", " | ".join(fmt(p2[c, [32 + 6 * w + k for k in (0, 1, 4, 5, 2, 3)]]) for w in range(5)))
rt = (C.c_int * 4)(); e = lib.glk_retries(rt); print("  retries: take, gate_up fins, qkvg fins (since the last read):", list(rt), "err", e)
ps = p[NSV:]; ro = ps[:, 1 + 4]
print("  GO operand ready quantiles:", fmt(torch.quantile(ro, torch.tensor([0, .1, .5, .9, 1.0], dtype=torch.float64))), " slowest CTAs:", (ro.argsort()[-6:] + NSV).tolist())
q5 = torch.tensor([0, .5, 1.0], dtype=torch.float64)
if ATT: print("  attention: after the launch before, data in, products, group ready, combined (quantiles over CTAs):", " | ".join(fmt(torch.quantile(ps[:120, k], q5)) for k in (35, 39, 36, 37, 38)),
              " QO operand waited until", fmt(p2[:T, 3]))
print("  GD round 0 / 1 / 2 first operand, last poll (min, median, max):", " | ".join(fmt(torch.quantile(ps[:, k][ps[:, k] > -1e6], q5)) if (ps[:, k] > -1e6).any() else "-" for k in (30, 31, 32, 34)))
names = ["QO", "GO", "N1", "GU", "GD", "N2", "GQ"]
print("start: min %.2f max %.2f us" % (p[:, 0].min(), p[:, 0].max()))
for i, (ty, _, _) in enumerate(OPS):
    if ty in (GO, GU, GD, GQ):
        r = [ps[:, 1 + 4 * i + k] for k in range(3)]
        print(f"  {names[i]}: operand ready {r[0].min():7.2f} .. {r[0].max():7.2f}   issued {r[1].median():7.2f} .. {r[1].max():7.2f}   sums out {r[2].median():7.2f} .. {r[2].max():7.2f}"
              f"   service SMs done {p[:NSV, 4 + 4 * i].median():7.2f} .. {p[:NSV, 4 + 4 * i].max():7.2f}")
    else:
        tk = p[:T, 4 + 4 * i]
        print(f"  {names[i]}: per-token step done {tk.min():7.2f} .. {tk.max():7.2f}")
for _ in range(3):
    e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True); e0.record(); gr.replay(); e1.record(); torch.cuda.synchronize()
us = e0.elapsed_time(e1) * 1e3 / R
by = (H * QD + 2 * FF * H + H * FF + QKVG * H) * 9 / 16
print(f"layer step: {us:.2f} us  ({by / us / 1e6:.2f} TB/s of weights; at 6.6 TB/s {by / 6.6e6:.2f} us)  x52 = {us * 52 / 1e3:.2f} ms", flush=True)
