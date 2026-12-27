"""Python side of the Muse Glimmer layer kernel (glk.cu): the layers' weights packed from the checkpoint, a step's buffers and
launches. Launch 0 runs layer 0's input norm and q/k/v/gate projection; launch l + 1 runs layer l from its attention output to
layer l + 1's attention inputs (the last: to the residual stream before the final norm)."""
import ctypes as C
import json
import os

import torch

H, FF, NH, NKV, HD = 6656, 19968, 32, 2, 128
QD, QKVG = NH * HD, 2 * NH * HD + 2 * NKV * HD
N0, QO, GO, N1, GU, GD, N2, GQ = range(8)
P = C.c_void_p
_lib = None


class Lay(C.Structure):
    _fields_ = [(n, P) for n in "wo wgu wd wq so sgu sd sq npa npf npo nin kc vc aux".split()] + \
               [("gu_gs", C.c_float), ("d_gs", C.c_float), ("rope", C.c_int)]


class Args(C.Structure):
    _fields_ = [("lay", Lay * 2), ("nops", C.c_int), ("T", C.c_int), ("ops", (C.c_int * 3) * 8)] + \
               [(n, P) for n in "attn emb gate h out q fnorm qn kn cs pos slot".split()] + \
               [("kv_sb", C.c_int64), ("kv_sp", C.c_int64), ("kv_sh", C.c_int64), ("kv_bs", C.c_int), ("eps", C.c_float), ("peps", C.c_float)] + \
               [(n, P) for n in "yo yg yd yq pinv bo bgu bd bq cnt prof".split()] + \
               [("at_kv", P), ("at_bt", P), ("at_seq", P), ("at_wl", C.c_int), ("at_scale", C.c_float), ("at_part", P), ("at_ml", P)]


def lib():
    global _lib
    if _lib is None:
        _lib = C.CDLL(os.environ.get("GLK_LIB", "/opt/glk/libglk.so"))
        s = (C.c_int * 8)()
        _lib.glk_sizes(s)
        assert (s[0], s[1]) == (C.sizeof(Args), C.sizeof(Lay)), (list(s), C.sizeof(Args), C.sizeof(Lay))
        _lib.ncnt, _lib.b16, _lib.b64, _lib.nch = s[2], s[4], s[5], s[7]
        _lib.glk_run.argtypes = [P, C.c_int, P]
    return _lib


class AArgs(C.Structure):  # gla.cu
    _fields_ = [("q", P), ("kv", P), ("sb", C.c_int64), ("sh", C.c_int64), ("sp", C.c_int64), ("bs", C.c_int), ("bt", P), ("seq", P),
                ("wl", C.c_int), ("scale", C.c_float), ("out", P), ("part", P), ("ml", P), ("cnt", P), ("prof", P)]


_alib = None


def alib():
    global _alib
    if _alib is None:
        _alib = C.CDLL(os.environ.get("GLA_LIB", "/opt/glk/libgla.so"))
        s = (C.c_int * 8)()
        _alib.gla_sizes(s)
        assert s[0] == C.sizeof(AArgs), (list(s), C.sizeof(AArgs))
        _alib.sizes = list(s)
        _alib.gla_run.argtypes = [P, P]
    return _alib


class Attn:
    """gla.cu: a step's sliding-window attention (16 tokens of one request, the last positions) over a paged bf16 cache,
    q [16, NH, HD] -> out [16, NH, HD]."""

    T = 16

    def __init__(self, q, out):
        s = alib().sizes
        self.keys, self.q, self.out, self.args = s[3], q, out, {}
        self.part = torch.empty(s[4], dtype=torch.float32, device=q.device)
        self.ml = torch.empty(2 * s[5], dtype=torch.float32, device=q.device)
        self.cnt = torch.zeros(s[6], dtype=torch.int32, device=q.device)

    def ok(self, cache, wl):
        return (cache.dtype == torch.bfloat16 and cache.dim() == 4 and cache.shape[1] == NKV and cache.shape[3] == 2 * HD
                and cache.stride(3) == 1 and 0 <= wl and wl + self.T <= self.keys)

    def bind(self, l, cache, bt, seq, wl, scale):
        """Layer l: its cache [blocks, NKV, block size, K | V], the request's block table and length (int32, the step's tokens included)."""
        assert self.ok(cache, wl) and bt.dtype == seq.dtype == torch.int32, (cache.shape, cache.stride(), cache.dtype, wl, bt.dtype, seq.dtype)
        self.args[l] = AArgs(q=self.q.data_ptr(), kv=cache.data_ptr(), sb=cache.stride(0), sh=cache.stride(1), sp=cache.stride(2),
                             bs=cache.shape[2], bt=bt.data_ptr(), seq=seq.data_ptr(), wl=wl, scale=scale * 1.4426950408889634,
                             out=self.out.data_ptr(), part=self.part.data_ptr(), ml=self.ml.data_ptr(), cnt=self.cnt.data_ptr())

    def launch(self, l):
        r = alib().gla_run(C.byref(self.args[l]), P(torch.cuda.current_stream().cuda_stream))
        if r:
            raise RuntimeError(f"gla launch {l}: CUDA error {r}")


_flib = None


def flib():
    global _flib
    if _flib is None:
        _flib = C.CDLL(os.environ.get("GFA_LIB", "/opt/glk/libgfa.so"))
        _flib.gfa_args.argtypes = [P, P, P, C.c_int64, C.c_int64, C.c_int64, C.c_int64, C.c_int, P, P, P, P, P, P, C.c_int, C.c_float]
        _flib.gfa_launch.argtypes = [P, P]
    return _flib


class Full:
    """gfa.cu: a step's full causal attention (16 tokens of one request, the last positions) over a paged bf16 cache, q [16, NH, HD] -> out
    [16, NH, HD], on every SM (2 x 74 CTAs)."""

    T, CTAS = 16, 148

    def __init__(self, q, out):
        s = (C.c_int * 8)(self.CTAS)
        flib().gfa_sizes(s)
        self.q, self.out, self.nargs, self.args = q, out, s[1], {}
        self.part = torch.empty(s[2], dtype=torch.float32, device=q.device)
        self.pl = torch.empty(s[3], dtype=torch.float32, device=q.device)
        self.cnt = torch.zeros(2, dtype=torch.int32, device=q.device)

    @staticmethod
    def ok(cache, wl):
        return cache.dtype == torch.bfloat16 and cache.dim() == 4 and cache.shape[1] == NKV and cache.shape[3] == 2 * HD and cache.stride(3) == 1 and wl < 0

    def bind(self, l, cache, bt, seq, scale) -> bool:
        """Layer l: its cache [blocks, NKV, block size, K | V], the request's block table and length (int32, the step's tokens included);
        False: not a shape gfa.cu takes."""
        assert bt.dtype == seq.dtype == torch.int32 and bt.is_contiguous()
        b = (C.c_char * (self.nargs + 64))()
        p = (C.addressof(b) + 63) // 64 * 64
        r = flib().gfa_args(p, self.q.data_ptr(), cache.data_ptr(), cache.shape[0], cache.stride(0), cache.stride(1), cache.stride(2), cache.shape[2],
                            bt.data_ptr(), seq.data_ptr(), self.out.data_ptr(), self.part.data_ptr(), self.pl.data_ptr(), self.cnt.data_ptr(), self.CTAS,
                            scale * 1.4426950408889634)
        if r == 0:
            self.args[l] = (b, p)
        return r == 0

    def launch(self, l):
        r = flib().gfa_launch(self.args[l][1], P(torch.cuda.current_stream().cuda_stream))
        if r:
            raise RuntimeError(f"gfa launch {l}: CUDA error {r}")


def pack_w(q, sc):
    """NVFP4 codes [M, K / 2] and e4m3 scales [M, K / 16] (bytes) -> [M / 128][K / 256] stages of 16384 bytes of codes and 2048 of scales."""
    n, k = q.shape
    a = q.reshape(n // 128, 16, 8, k // 128, 4, 2, 16).permute(0, 3, 4, 1, 5, 2, 6).reshape(n // 128, k // 128, 16384)
    b = sc.reshape(n // 128, 4, 32, k // 128, 4, 4).permute(0, 3, 4, 2, 1, 5).reshape(n // 128, k // 128, 2048)
    return torch.cat([a, b], -1).contiguous()


class Ckpt:
    """Tensors of a safetensors checkpoint by name, loaded to `dev`."""

    def __init__(self, path, dev):
        self.path, self.dev, self.files = path, dev, {}
        self.map = json.load(open(os.path.join(path, "model.safetensors.index.json")))["weight_map"]

    def __call__(self, name):
        from safetensors import safe_open

        f = self.map[name]
        if f not in self.files:
            self.files[f] = safe_open(os.path.join(self.path, f), "pt", device=str(self.dev))
        return self.files[f].get_tensor(name)


class Layer:
    """Layer l's projections (packed, with per-row global scales) and norms, from checkpoint `ck`."""

    def __init__(self, ck, l, prefix="model.language_model.layers."):
        p, dev = f"{prefix}{l}.", ck.dev
        nv = lambda n: (ck(p + n + ".weight").view(torch.uint8), ck(p + n + ".weight_scale").view(torch.uint8),
                        float(ck(p + n + ".weight_scale_2").float().max()))
        rows = lambda parts: torch.cat([torch.full((q.shape[0],), g, device=dev) for q, _, g in parts])
        q, s, g = nv("self_attn.o_proj")
        self.wo, self.so = pack_w(q, s), torch.full((H,), g, device=dev)
        gu = [nv("mlp.gate_proj"), nv("mlp.up_proj")]
        ins = max(float(ck(p + f"mlp.{n}_proj.input_scale").float().max()) for n in ("gate", "up"))  # (vLLM's merged input scale)
        idx = torch.arange(2 * FF, device=dev).view(2, FF // 64, 64).permute(1, 0, 2).reshape(-1)  # tiles: 64 gate rows, the same 64 up rows
        self.wgu = pack_w(torch.cat([x[0] for x in gu])[idx], torch.cat([x[1] for x in gu])[idx])
        self.sgu, self.gu_gs = (rows(gu) * ins)[idx].contiguous(), 1.0 / ins
        q, s, g = nv("mlp.down_proj")
        ins = float(ck(p + "mlp.down_proj.input_scale").float().max())
        self.wd, self.sd, self.d_gs = pack_w(q, s), torch.full((H,), g * ins, device=dev), 1.0 / ins
        qkvg = [nv(f"self_attn.{n}_proj") for n in ("q", "k", "v", "gate")]
        self.wq, self.sq = pack_w(torch.cat([x[0] for x in qkvg]), torch.cat([x[1] for x in qkvg])), rows(qkvg)
        nm = lambda n: ck(p + n + ".weight").to(torch.bfloat16).contiguous()
        self.npa, self.npf, self.npo, self.nin = (nm(n) for n in ("post_attention_layernorm", "pre_feedforward_layernorm",
                                                                    "post_feedforward_layernorm", "input_layernorm"))


ptr = lambda x: None if x is None else x.data_ptr()


class Step:
    """The buffers and launches of a step of T tokens over `layers` (Layer); rope[l]: layer l rotates q / k; cs: [pos][cos 64 | sin 64]
    float32; aux: {i: a copy of the residual stream after layer i - 1}; enorm: the embeddings get a weightless norm first; fnorm: the
    final norm's weight (float32, x w), applied to self.out."""

    def __init__(self, layers, T, dev, *, eps, peps, qscale, cs, rope, fnorm, aux=(), enorm=False):
        L, n = lib(), len(layers)
        self.T, self.nc, self.layers = T, torch.cuda.get_device_properties(dev).multi_processor_count, layers
        z = lambda *sh, dt=torch.float32: torch.zeros(*sh, dtype=dt, device=dev)
        i64, bf, u8 = torch.int64, torch.bfloat16, torch.uint8
        self.yo, self.yg, self.yd, self.yq = z(16, H, dt=i64), z(16, 2 * FF, dt=i64), z(16, H, dt=i64), z(16, QKVG, dt=i64)
        self.pinv, self.cnt = z(128), z(L.ncnt, dt=torch.int32)
        self.bo, self.bgu = z(QD // 256 * L.b64, dt=u8), z(H // 256 * L.b16, dt=u8)
        self.bd, self.bq = z(FF // 256 * L.b16, dt=u8), z(H // 256 * L.b64, dt=u8)
        self.emb, self.h, self.out = z(T, H, dt=bf), z(T, H, dt=bf), z(T, H, dt=bf)
        self.q, self.k, self.v, self.gate = z(T, QD, dt=bf), z(T, NKV * HD, dt=bf), z(T, NKV * HD, dt=bf), z(T, QD)
        self.attn = z(T, QD, dt=bf)
        self.fnorm, self.pos, self.slot = fnorm.float().contiguous(), z(T, dt=i64), torch.arange(T, device=dev)
        self.qn, self.kn, self.cs = torch.full((HD,), qscale, device=dev), torch.ones(HD, device=dev), cs
        self.aux = {i: z(T, H, dt=bf) for i in aux if i > 0}

        def lay(l, nxt):  # layer l's MLP side (nxt False) or its attention inputs' side
            x = layers[l]
            if nxt:
                return Lay(wq=ptr(x.wq), sq=ptr(x.sq), nin=ptr(x.nin), kc=ptr(self.k), vc=ptr(self.v), rope=int(rope[l]))
            return Lay(wo=ptr(x.wo), wgu=ptr(x.wgu), wd=ptr(x.wd), so=ptr(x.so), sgu=ptr(x.sgu), sd=ptr(x.sd), npa=ptr(x.npa),
                       npf=ptr(x.npf), npo=ptr(x.npo), aux=ptr(self.aux.get(l + 1)), gu_gs=x.gu_gs, d_gs=x.d_gs)

        def args(lays, ops):
            a = Args(lay=(Lay * 2)(*lays), nops=len(ops), T=T, attn=ptr(self.attn), emb=ptr(self.emb), gate=ptr(self.gate), h=ptr(self.h), out=ptr(self.out),
                     q=ptr(self.q), fnorm=ptr(self.fnorm), qn=ptr(self.qn), kn=ptr(self.kn), cs=ptr(cs), pos=ptr(self.pos),
                     slot=ptr(self.slot), kv_sb=NKV * HD, kv_sp=0, kv_sh=HD, kv_bs=1, eps=eps, peps=peps)
            for i, o in enumerate(ops):
                for j, v in enumerate(o):
                    a.ops[i][j] = v
            for nm in "yo yg yd yq pinv bo bgu bd bq cnt".split():
                setattr(a, nm, ptr(getattr(self, nm)))
            return a

        mlp = [(QO, 0, 0), (GO, 0, 0), (N1, 0, 0), (GU, 0, 0), (GD, 0, 0)]
        self.args = [args((Lay(), lay(0, True)), [(N0, 1, int(enorm)), (GQ, 1, 0)])]
        for l in range(n):
            last = l == n - 1
            self.args.append(args((lay(l, False), Lay() if last else lay(l + 1, True)), mlp + ([(N2, 0, 1)] if last else [(N2, 0, 0), (GQ, 1, 0)])))

    def bind(self, ids_emb, pos, kv=None):
        """Read the embeddings `ids_emb` [T, H] and positions `pos` [T] (int64) in place; kv[l] = (cache [blocks, NKV, block size, K | V],
        slot of each token [T] (int64, < 0: none)): layer l's K / V go straight into its paged cache, else to self.k / self.v."""
        assert pos.dtype == torch.int64 and pos.is_contiguous() and ids_emb.is_contiguous()
        for a in self.args:
            a.emb, a.pos = ids_emb.data_ptr(), pos.data_ptr()
        for l, (c, sl) in enumerate(kv or []):
            ok = c.dtype == torch.bfloat16 and c.dim() == 4 and c.shape[1] == NKV and c.shape[3] == 2 * HD and c.stride(3) == 1
            assert ok and sl.dtype == torch.int64, (c.shape, c.stride(), c.dtype, sl.dtype)
            a = self.args[l]  # (launch l runs layer l's q / k / v / gate)
            a.lay[1].kc, a.lay[1].vc = c[..., :HD].data_ptr(), c[..., HD:].data_ptr()
            a.kv_sb, a.kv_sh, a.kv_sp, a.kv_bs, a.slot = c.stride(0), c.stride(1), c.stride(2), c.shape[2], sl.data_ptr()

    def att_ok(self, cache, wl):
        """Launch i + 1 can run layer i's attention first (sliding window wl, this cache [blocks, NKV, block size, K | V])."""
        return (self.T == 16 and self.nc - 16 >= 120 and cache.dtype == torch.bfloat16 and cache.dim() == 4 and cache.shape[1] == NKV
                and cache.shape[3] == 2 * HD and cache.stride(3) == 1 and 0 <= wl and wl + 16 <= lib().nch * 144)

    def att(self, i, cache=None, bt=None, seq=None, wl=0, scale=1.0):
        """Launch i (> 0) first runs layer i - 1's attention (its cache, the request's block table and length, int32: one request of
        16 tokens, the step's included) into self.attn; cache None: it is done before the launch (vLLM's backend)."""
        a = self.args[i]
        if cache is None:
            a.at_kv = None
            return
        assert self.att_ok(cache, wl) and bt.dtype == seq.dtype == torch.int32 and bt.is_contiguous(), (cache.shape, cache.stride(), wl, bt.dtype, seq.dtype)
        if i < len(self.args) - 1:  # (its q / k / v writes use the same layout)
            assert (a.kv_sb, a.kv_sh, a.kv_sp, a.kv_bs) == (cache.stride(0), cache.stride(1), cache.stride(2), cache.shape[2]), "caches of one layout"
        a.kv_sb, a.kv_sh, a.kv_sp, a.kv_bs = cache.stride(0), cache.stride(1), cache.stride(2), cache.shape[2]
        if not hasattr(self, "apart"):
            n = 8 * lib().nch * 64
            self.apart, self.aml = torch.zeros(n * HD, dtype=torch.float32, device=cache.device), torch.zeros(2 * n, dtype=torch.float32, device=cache.device)
        a.at_kv, a.at_bt, a.at_seq, a.at_wl, a.at_scale = cache.data_ptr(), bt.data_ptr(), seq.data_ptr(), wl, scale * 1.4426950408889634
        a.at_part, a.at_ml = self.apart.data_ptr(), self.aml.data_ptr()

    def launch(self, i):
        """Launch i on the current stream (i > 0: layer i - 1's attention output in self.attn)."""
        a = self.args[i]
        r = lib().glk_run(C.byref(a), self.nc, P(torch.cuda.current_stream().cuda_stream))
        if r:
            raise RuntimeError(f"glk launch {i}: CUDA error {r}")
