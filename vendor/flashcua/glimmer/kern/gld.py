"""Python side of the drafter kernel (gld.cu): the drafter's layers packed from its checkpoint, a step's buffers and launches. Launch 0
runs layer 0's input norm, kernel projection, convolution and q / k / v; launch l + 1 runs layer l from its attention output to layer
l + 1's attention inputs (the last: to the final norm's output)."""
import ctypes as C
import os

import torch

from glk import Ckpt, pack_w


class DCkpt(Ckpt):
    """A checkpoint of one safetensors file (or an index)."""

    def __init__(self, path, dev):
        if os.path.exists(os.path.join(path, "model.safetensors.index.json")):
            return super().__init__(path, dev)
        from safetensors import safe_open

        self.path, self.dev, self.files = path, dev, {}
        with safe_open(os.path.join(path, "model.safetensors"), "pt") as f:
            self.map = {k: "model.safetensors" for k in f.keys()}

H, FF, NH, NKV, HD = 6656, 19968, 32, 8, 128
QD, QKV, NG = NH * HD, NH * HD + 2 * NKV * HD, 6656 // 16
KP, KPP = 4 * NG, 3
N0, AO, GO, N1, GKM, C0, GU, GD, N2, GKA, C1, GQ = range(12)
P = C.c_void_p
_lib = None


class Lay(C.Structure):
    _fields_ = [(n, P) for n in "wo wgu wd wq wka wkm so sgu sd sq ska skm nin npa qn kn ba bm kc vc gm".split()]


class At(C.Structure):
    _fields_ = [("kv", P), ("bt", P), ("seq", P), ("wl", C.c_int), ("scale", C.c_float), ("part", P), ("ml", P)]


class Args(C.Structure):
    _fields_ = [("lay", Lay * 2), ("nops", C.c_int), ("T", C.c_int), ("ops", (C.c_int * 3) * 12)] + \
               [(n, P) for n in "attn emb h hn1 hn2 out q dka fnorm cs".split()] + [("cs32", C.c_int)] + \
               [(n, P) for n in "pos slot".split()] + \
               [("kv_sb", C.c_int64), ("kv_sp", C.c_int64), ("kv_sh", C.c_int64), ("kv_bs", C.c_int), ("eps", C.c_float)] + \
               [(n, P) for n in "yo ykm yg yd yka yq pinv bo bkm bgu bd bka bq cnt prof".split()] + [("at", At)]


def lib():
    global _lib
    if _lib is None:
        _lib = C.CDLL(os.environ.get("GLD_LIB", "/opt/glk/libgld.so"))
        s = (C.c_int * 8)()
        _lib.gld_sizes(s)
        assert (s[0], s[1]) == (C.sizeof(Args), C.sizeof(Lay)), (list(s), C.sizeof(Args), C.sizeof(Lay))
        _lib.ncnt, _lib.b64, _lib.nch, _lib.grid = s[2], s[4], s[6], s[7]
        _lib.gld_run.argtypes = [P, C.c_int, P]
    return _lib


_E2M1 = torch.tensor([0, 0.5, 1, 1.5, 2, 3, 4, 6])


def e2m1(v):
    """v (|v| <= 6 after saturation) rounded to the e2m1 grid (nearest, ties to the even code) -> (codes 0 .. 15, values)."""
    a = v.abs().clamp(max=6.0)
    step = torch.where(a >= 4, 2.0, torch.where(a >= 2, 1.0, 0.5))
    r = torch.round(a / step) * step
    idx = torch.where(r >= 4, 6 + (r - 4) / 2, torch.where(r >= 2, 4 + (r - 2), r * 2)).to(torch.uint8)
    neg = (v < 0) & (r > 0)
    return idx | (neg.to(torch.uint8) << 3), torch.where(v < 0, -r, r)


def pieces(w, n=4):
    """bf16 weights [M, K] as n NVFP4 pieces, each a per-row global scale on the row's largest value, piece p 8^p finer: [(codes [M, K / 2],
    e4m3 scales [M, K / 16] (bytes), 1 / global scale [M])]."""
    x = w.float()
    m, k = x.shape
    gs = 64 * 6 / x.abs().amax(1).clamp_min(1e-30)
    out = []
    for p in range(n):
        g = (gs * 8 ** p)[:, None]
        xb = x.view(m, k // 16, 16)
        s = xb.abs().amax(-1) * g / 6
        c8 = s.to(torch.float8_e4m3fn).view(torch.uint8)
        sc = c8.view(torch.float8_e4m3fn).float()
        c8 = torch.where((sc < s) & (c8 < 0x7E), c8 + 1, c8)
        sc = c8.view(torch.float8_e4m3fn).float()
        inv = torch.where(sc > 0, g / sc, torch.zeros_like(sc))
        code, val = e2m1(xb * inv[..., None])
        x = x - (val * (sc / g)[..., None]).view(m, k)
        out.append(((code[..., 0::2] | (code[..., 1::2] << 4)).view(m, k // 2).contiguous(), c8.contiguous(), (1 / g[:, 0]).contiguous()))
    return out


def dequant(q, sc, g):
    """NVFP4 codes [M, K / 2], e4m3 scales [M, K / 16] (bytes), a global scale (or per row) -> float32 [M, K]."""
    m = q.shape[0]
    lo, hi = q & 15, q >> 4
    code = torch.stack([lo, hi], -1).view(m, -1).long()
    val = _E2M1.to(q.device)[code & 7] * torch.where(code >= 8, -1.0, 1.0)
    s = sc.view(torch.float8_e4m3fn).float().repeat_interleave(16, 1)
    g = torch.as_tensor(g, device=q.device, dtype=torch.float32)
    return val * s * (g[:, None] if g.dim() else g)


class Layer:
    """Drafter layer l: projections packed (per-row global scales), norms, the convolutions' base kernels."""

    def __init__(self, ck, l, prefix="layers."):
        p, dev = f"{prefix}{l}.", ck.dev
        self.raw = {}
        nv = lambda n: (ck(p + n + ".weight").view(torch.uint8), ck(p + n + ".weight_scale").view(torch.uint8),
                        float(ck(p + n + ".weight_scale_2").float().max()))
        rows = lambda parts: torch.cat([torch.full((q.shape[0],), g, device=dev) for q, _, g in parts])
        o = nv("self_attn.o_proj")
        self.wo, self.so = pack_w(o[0], o[1]), rows([o])
        gu = [nv("mlp.gate_proj"), nv("mlp.up_proj")]
        idx = torch.arange(2 * FF, device=dev).view(2, FF // 64, 64).permute(1, 0, 2).reshape(-1)  # tiles: 64 gate rows, the same 64 up rows
        self.wgu = pack_w(torch.cat([x[0] for x in gu])[idx], torch.cat([x[1] for x in gu])[idx])
        self.sgu = rows(gu)[idx].contiguous()
        d = nv("mlp.down_proj")
        self.wd, self.sd = pack_w(d[0], d[1]), rows([d])
        qkv = [nv(f"self_attn.{n}_proj") for n in ("q", "k", "v")]
        self.wq, self.sq = pack_w(torch.cat([x[0] for x in qkv]), torch.cat([x[1] for x in qkv])), rows(qkv)
        self.raw.update(o=o, gate=gu[0], up=gu[1], down=d, q=qkv[0], k=qkv[1], v=qkv[2])
        for nm, src in (("ka", "attention_conv"), ("km", "mlp_conv")):
            w = ck(p + src + ".kernel_projection.weight")
            pc = pieces(w, KPP)
            il = lambda t: t.view(KPP, KP // 128, 128, *t.shape[2:]).transpose(0, 1).reshape(KPP * KP, *t.shape[2:]).contiguous()  # tiles: 128 rows of a piece
            codes, scs, gsc = (il(torch.stack([x[i] for x in pc])) for i in range(3))
            setattr(self, "w" + nm, pack_w(codes, scs))
            setattr(self, "s" + nm, gsc)
            setattr(self, "b" + nm[1], ck(p + src + ".base_kernel").to(torch.bfloat16).contiguous())
            self.raw[nm] = w
        bf = lambda n: ck(p + n + ".weight").to(torch.bfloat16).contiguous()
        self.nin, self.npa, self.qn, self.kn = bf("input_layernorm"), bf("post_attention_layernorm"), bf("self_attn.q_norm"), bf("self_attn.k_norm")
        self.gm = torch.full((1,), 16.0, device=dev)


ptr = lambda x: None if x is None else x.data_ptr()


class Step:
    """The buffers and launches of a drafter step of T (<= 16) tokens over `layers` (Layer); cs: rope [pos][cos 64 | sin 64] (float32 or
    bf16); fnorm: the final norm's weight. self.q / self.attn: the attention's input / output, [T, NH * HD]. att: layer l's attention
    first in launch l + 1 (bind's caches, block table and length), else between the launches (self.attn its output)."""

    def __init__(self, layers, T, dev, *, eps, cs, fnorm, att=False):
        L, n = lib(), len(layers)
        self.T, self.nc, self.layers = T, torch.cuda.get_device_properties(dev).multi_processor_count, layers
        z = lambda *sh, dt=torch.float32: torch.zeros(*sh, dtype=dt, device=dev)
        i64, bf, u8 = torch.int64, torch.bfloat16, torch.uint8
        self.yo, self.ykm, self.yg, self.yd = z(16, H, dt=i64), z(16, KP, dt=i64), z(16, 2 * FF, dt=i64), z(16, H, dt=i64)
        self.yka, self.yq = z(16, KP, dt=i64), z(16, QKV, dt=i64)
        self.pinv, self.cnt = z(6 * 128), z(L.ncnt, dt=torch.int32)
        self.bo, self.bkm, self.bgu = z(QD // 256 * L.b64, dt=u8), z(H // 256 * L.b64, dt=u8), z(H // 256 * L.b64, dt=u8)
        self.bd, self.bka, self.bq = z(FF // 256 * L.b64, dt=u8), z(H // 256 * L.b64, dt=u8), z(H // 256 * L.b64, dt=u8)
        self.emb, self.h, self.hn1, self.hn2, self.out = (z(T, H, dt=bf) for _ in range(5))
        self.q, self.attn, self.dka = z(T, QD, dt=bf), z(T, QD, dt=bf), z(T, 2 * NG)
        self.k, self.v = z(n, T, NKV * HD, dt=bf), z(n, T, NKV * HD, dt=bf)  # (no cache bound: layer l's K / V here, slot = token)
        self.cs, self.fnorm = cs, fnorm.to(bf).contiguous()
        self.pos, self.slot = z(T, dt=i64), torch.arange(T, device=dev)
        self.att = att and T == 16
        self.part, self.ml = z(8 * L.nch * 64 * HD), z(8 * L.nch * 64 * 2)

        def lay(l):
            x = layers[l]
            return Lay(**{f: ptr(getattr(x, f)) for f in "wo wgu wd wq wka wkm so sgu sd sq ska skm nin npa qn kn ba bm gm".split()},
                       kc=ptr(self.k[l]), vc=ptr(self.v[l]))

        def args(lays, ops):
            a = Args(lay=(Lay * 2)(*lays), nops=len(ops), T=T, attn=ptr(self.attn), emb=ptr(self.emb), h=ptr(self.h), hn1=ptr(self.hn1),
                     hn2=ptr(self.hn2), out=ptr(self.out), q=ptr(self.q), dka=ptr(self.dka), fnorm=ptr(self.fnorm), cs=ptr(cs),
                     cs32=int(cs.dtype == torch.float32), pos=ptr(self.pos), slot=ptr(self.slot), kv_sb=0, kv_sp=NKV * HD, kv_sh=HD, kv_bs=1 << 30,
                     eps=eps)
            for i, o in enumerate(ops):
                for j, v in enumerate(o):
                    a.ops[i][j] = v
            for nm in "yo ykm yg yd yka yq pinv bo bkm bgu bd bka bq cnt".split():
                setattr(a, nm, ptr(getattr(self, nm)))
            return a

        att = [(GKA, 1, 0), (C1, 1, 0), (GQ, 1, 0)]
        mlp = [(AO, 0, 0)] * (not self.att) + [(GO, 0, 0), (N1, 0, 0), (GKM, 0, 0), (C0, 0, 0), (GU, 0, 0), (GD, 0, 0)]
        self.args = [args((Lay(), lay(0)), [(N0, 1, 0)] + att)]
        for l in range(n):
            last = l == n - 1
            self.args.append(args((lay(l), Lay() if last else lay(l + 1)), mlp + ([(N2, 0, 1)] if last else [(N2, 0, 0)] + att)))

    def bind(self, emb, pos, kv=None, bt=None, seq=None, wl=2047, scale=HD ** -0.5):
        """Read the embeddings `emb` [T, H] and positions `pos` [T] (int64) in place; kv[l] = (cache [blocks, NKV, block size, K | V],
        slot of each token [T] (int64, < 0: none)): layer l's K / V go straight into its paged cache. With att: the request's block table
        bt (int32) and length seq ([1] int32, the T tokens included); key j visible to the token at position p when j >= p - wl."""
        assert pos.dtype == torch.int64 and pos.is_contiguous() and emb.is_contiguous() and emb.dtype == torch.bfloat16
        for a in self.args:
            a.emb, a.pos = emb.data_ptr(), pos.data_ptr()
        for l, (c, sl) in enumerate(kv or []):
            ok = c.dtype == torch.bfloat16 and c.dim() == 4 and c.shape[1] == NKV and c.shape[3] == 2 * HD and c.stride(3) == 1
            assert ok and sl.dtype == torch.int64, (c.shape, c.stride(), c.dtype, sl.dtype)
            a = self.args[l]  # (launch l writes layer l's K / V)
            a.lay[1].kc, a.lay[1].vc = c[..., :HD].data_ptr(), c[..., HD:].data_ptr()
            a.kv_sb, a.kv_sh, a.kv_sp, a.kv_bs, a.slot = c.stride(0), c.stride(1), c.stride(2), c.shape[2], sl.data_ptr()
        if self.att:
            assert kv and bt.dtype == seq.dtype == torch.int32 and bt.is_contiguous()
            for a in self.args:  # (the strides: every layer's cache alike)
                a.kv_sb, a.kv_sh, a.kv_sp, a.kv_bs = self.args[0].kv_sb, self.args[0].kv_sh, self.args[0].kv_sp, self.args[0].kv_bs
            for l, (c, _) in enumerate(kv):
                self.args[l + 1].at = At(kv=c.data_ptr(), bt=bt.data_ptr(), seq=seq.data_ptr(), wl=wl, scale=scale * 1.4426950408889634,
                                         part=self.part.data_ptr(), ml=self.ml.data_ptr())

    def launch(self, i):
        r = lib().gld_run(C.byref(self.args[i]), self.nc, P(torch.cuda.current_stream().cuda_stream))
        if r:
            raise RuntimeError(f"gld launch {i}: CUDA error {r}")
