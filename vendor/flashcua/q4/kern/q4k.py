"""Python side of the Qwen4 verify megakernel (mk.cu): weight packing, the launch's tables, launches on the current stream."""
import ctypes as C
import os

import torch

HCD, HCU, INP, GDN, OUT, RTR, SH2, TOP, EX1, EX2, EXB = range(11)
NAMES = ("down", "up", "in_proj", "gdn", "out_proj", "router", "shared 2", "top 8", "expert 1", "expert 2", "operand")
NONE = 255
_lib = None


class Op(C.Structure):
    _fields_ = [*[(n, C.c_uint8) for n in ("type", "lay", "hc", "src", "prev", "parts", "dep", "rk")], ("acc", C.c_uint32)]


class HcD(C.Structure):
    _fields_ = [(n, C.c_uint64) for n in ("norm", "down", "inj", "up")]


class LayD(C.Structure):
    _fields_ = [("hc", HcD * 2), *[(n, C.c_uint64) for n in ("inp", "ba", "outw", "conv", "gnorm", "alog", "dt", "S", "C", "slots")], ("s_slot", C.c_int64), ("c_slot", C.c_int64),
                ("c_ch", C.c_int), ("c_pos", C.c_int), *[(n, C.c_uint64) for n in ("inp_s", "out_s", "gate", "sgate", "sh1", "sh2", "sh1_s", "sh2_s", "ex1", "ex2", "ex1_s", "ex2_s")], ("gs1", C.c_float), ("gs2", C.c_float)]


class Args(C.Structure):
    _fields_ = [*[(n, C.c_uint64) for n in ("lay", "accepted", "h", "out", "shared", "sgate", "inj", "h_out", "y_out", "inj_out", "acc", "count", "y", "inp", "core", "ssq", "routes", "prof")],
                ("nlay", C.c_int), ("nops", C.c_int), ("T", C.c_int), ("nacc", C.c_int), ("eps", C.c_float), ("geps", C.c_float), ("qscale", C.c_float), ("ops", Op * 56)]


def lib():
    global _lib
    if _lib is None:
        _lib = C.CDLL(os.environ.get("Q4K_LIB", "/opt/q4k/libq4k.so"))
        s = (C.c_int * 8)()
        _lib.q4k_sizes(s)
        assert (s[0], s[1], s[4]) == (C.sizeof(Args), C.sizeof(LayD), C.sizeof(Op)), (list(s), C.sizeof(Args), C.sizeof(LayD), C.sizeof(Op))
        _lib.smem, _lib.nc = s[2], s[3]
        _lib.q4k_mk.argtypes = [C.c_void_p, C.c_void_p]
    return _lib


def pack(w, kb):
    """[128 n, K] bf16 -> [K / kb][n][kb / 16 k steps][16 row groups][2][8 rows][8 values]: a CTA's rows x K block is one contiguous piece."""
    n, k = w.shape
    return w.reshape(n // 128, 16, 8, k // kb, kb // 16, 2, 8).permute(3, 0, 4, 1, 5, 2, 6).contiguous()


def to_f8(w, edges):
    """bf16 [rows, K] -> e4m3 codes with one scale per row and K part (edges: the parts' bounds), and the scales [parts][rows]."""
    parts, scales = [], []
    for a, b in zip(edges, edges[1:]):
        x = w[:, a:b].float(); s = x.abs().amax(1, keepdim=True).clamp_min(1e-20) / 448.0
        parts.append((x / s).clamp(-448, 448).to(torch.float8_e4m3fn).view(torch.uint8)); scales.append(s[:, 0])
    return parts, torch.stack(scales).contiguous()


def pack8(q, kb):
    """[128 n, K] bytes -> [K / kb][n][kb / 32 k steps][16 row groups][2][8 rows][16 bytes]"""
    n, k = q.shape
    return q.reshape(n // 128, 16, 8, k // kb, kb // 32, 2, 16).permute(3, 0, 4, 1, 5, 2, 6).contiguous()


def pack_nv(q, sc):
    """NVFP4 [E, 128 n, K / 2] codes and [E, 128 n, K / 16] e4m3 scales (bytes) -> [E][n][K / 256] stages of 16384 bytes of codes (as pack8) and 2048 of
    scales: 4 k steps x [32 rows][4 row groups][4 blocks], as tcgen05.cp brings them to the lanes."""
    e, n, k = q.shape
    a = q.reshape(e, n // 128, 16, 8, k // 128, 4, 2, 16).permute(0, 1, 4, 5, 2, 6, 3, 7).reshape(e, n // 128, k // 128, 16384)
    b = sc.reshape(e, n // 128, 4, 32, k // 128, 4, 4).permute(0, 1, 4, 5, 3, 2, 6).reshape(e, n // 128, k // 128, 2048)
    return torch.cat([a, b], -1)


class HC:
    """One gated residual: norm [8192], down [260.., 8192], up [8192, 256]."""

    def __init__(self, norm, down, up):
        self.norm, self.down, self.inj = norm.contiguous(), pack(down[:256], 128), down[256:260].contiguous()
        self.up = pack(up.reshape(4, 64, 32, 256).permute(1, 0, 2, 3).reshape(64 * 128, 256), 256)

    def fill(self, d):
        d.norm, d.down, d.inj, d.up = (t.data_ptr() for t in (self.norm, self.down, self.inj, self.up))


class Layer:
    """A linear-attention layer: its two gated residuals, projections (bf16) and states."""

    def __init__(self, hc, qkvz=None, ba=None, out=None, conv=None, gnorm=None, alog=None, dt=None):
        self.hc, self.moe, self.lin = hc, None, qkvz is not None
        if not self.lin: return                                                         # a sparse-attention layer: residuals and experts only
        q, self.inp_s = to_f8(qkvz, (0, 768, 1408, 2048))                               # every K part takes 768 columns of storage
        self.inp = torch.cat([pack8(torch.nn.functional.pad(x, (0, 768 - x.shape[1])), 768) for x in q])
        q, self.out_s = to_f8(out, range(0, 4097, 512))
        self.outw, self.ba = torch.cat([pack8(x, 512) for x in q]), ba.contiguous()
        self.conv, self.gnorm, self.alog, self.dt = conv.contiguous(), gnorm.contiguous(), alog.float().contiguous(), dt.float().contiguous()


    def set_moe(self, gate, sgate, sh_gate_up, sh_down, ex1, ex2, ex1_s, ex2_s, gs1, gs2):
        """gate [256, 2048], sgate [2048], the shared expert's [1024, 2048] (gate, then up) and [2048, 512], all bf16; routed experts: pack_nv of (codes
        [256, 1024, 1024], scales [256, 1024, 128]) with gate rows first and of ([256, 2048, 256], [256, 2048, 32]), their global scales [256]; gs1, gs2: 1 / the static input scales."""
        self.gs = (gs1, gs2)
        q1, s1 = to_f8(sh_gate_up, (0, 512, 1024, 1536, 2048)); q2, s2 = to_f8(sh_down, (0, 512))
        self.moe = dict(gate=pack(gate, 256), sgate=sgate.reshape(-1).contiguous(), sh1=torch.cat([pack8(x, 512) for x in q1]), sh2=pack8(q2[0], 512), sh1_s=s1, sh2_s=s2[0].contiguous(),
                        ex1=ex1, ex2=ex2, ex1_s=ex1_s.float().contiguous(), ex2_s=ex2_s.float().contiguous())

    def fill(self, d, state=None):
        for h, x in zip(self.hc, d.hc):
            if h is not None: h.fill(x)
        if self.lin:
          for n in ("inp", "ba", "outw", "conv", "gnorm", "alog", "dt", "inp_s", "out_s"): setattr(d, n, getattr(self, n).data_ptr())
        if self.moe:
            for n, t in self.moe.items(): setattr(d, n, t.data_ptr())
            d.gs1, d.gs2 = self.gs
        if state is None: return
        S, conv_state, slots = state
        d.S, d.C, d.slots = S.data_ptr(), conv_state.data_ptr(), slots.data_ptr()
        d.s_slot, d.c_slot, d.c_ch, d.c_pos = S.stride(0), conv_state.stride(0), conv_state.stride(1), conv_state.stride(2)


SUMS = {HCD: 4 * 8 * 264, OUT: 8 * 2048, RTR: 8 * 2048, EX1: 64 * 1024, EX2: 8 * 2048}


def build_ops(blocks):
    """blocks: (kind, layer) with kind A (boundary 0 + linear attention), M (boundary 1 + experts), E0 / E1 (the launch's last boundary, the layer's residual
    0 or 1). Returns the Op list and the number of words of its sums."""
    ops, acc, src, prev, rank = [], 0, (NONE, 0), NONE, {}

    def add(ty, lay, hc=0, dep=0, parts=0, s=NONE, p=NONE):
        nonlocal acc
        rk = rank.get(ty, 0); rank[ty] = rk + 1
        ops.append(Op(ty, lay, hc, s, p, parts, dep, rk, acc)); acc += SUMS.get(ty, 0)
        return len(ops) - 1
    for kind, l in blocks:
        hc = {"A": 0, "M": 1, "E0": 0, "E1": 1}[kind]
        d = add(HCD, l, hc, 0, src[1], src[0], prev); u = add(HCU, l, hc, 0, src[1], src[0], prev); prev = d
        if kind == "A":
            i = add(INP, l, dep=u); g = add(GDN, l, dep=i); src = (add(OUT, l, dep=g), 8)
        elif kind == "M":
            add(RTR, l, dep=u); add(EXB, l, dep=u); add(TOP, l); add(EX1, l); add(SH2, l); src = (add(EX2, l), 17)
    assert len(ops) <= 56 and rank[HCU] <= 8, (len(ops), rank)
    return ops, acc


class Launch:
    """A launch: its operations and tables. `scratch` is shared by all launches of a stream (they run one after the other)."""

    def __init__(self, ops, layers, states, device, eps=1e-6, geps=1e-6, qscale=128 ** -0.5):
        """ops: build_ops(...); states: per layer (recurrent, convolution, slots)."""
        ops, nacc = ops
        L = lib()
        self.keep, self.T = (layers, states), None
        t = (LayD * len(layers))()
        for d, l, s in zip(t, layers, states): l.fill(d, s)
        self.table = torch.frombuffer(bytearray(bytes(t)), dtype=torch.uint8).to(device)
        self.acc = torch.zeros(2 * nacc, dtype=torch.int64, device=device)
        self.count = torch.zeros(16, dtype=torch.int64, device=device)
        self.words = [torch.zeros(n, dtype=torch.int32, device=device) for n in (8 * 2048, 3 * 8 * (12288 + 64), 8 * 4096, 8 * 32 * 4, 8 * 8 * 2)]
        a = self.args = Args()
        a.lay, a.acc, a.count = self.table.data_ptr(), self.acc.data_ptr(), self.count.data_ptr()
        a.y, a.inp, a.core, a.ssq, a.routes = (w.data_ptr() for w in self.words)
        a.nacc = nacc
        self.prof = torch.zeros(144 * 64 * 8, dtype=torch.int32, device=device); a.prof = self.prof.data_ptr()
        a.nlay, a.nops, a.eps, a.geps, a.qscale = len(layers), len(ops), eps, geps, qscale
        for i, o in enumerate(ops): a.ops[i] = o

    def __call__(self, h, out, shared=None, sgate=None, inj=None, accepted=None, want=True):
        a, p = self.args, lambda t: 0 if t is None else t.data_ptr()
        T = a.T = h.shape[0]
        h2, y, inj2 = h.new_empty(T, 8192), h.new_empty(T, 2048), h.new_empty(T, 4)
        a.h, a.out, a.shared, a.sgate, a.inj, a.accepted = p(h), p(out), p(shared), p(sgate), p(inj), p(accepted)
        a.h_out, a.y_out, a.inj_out = p(h2), p(y), p(inj2)
        rc = lib().q4k_mk(torch.cuda.current_stream().cuda_stream, C.byref(a))
        if rc: raise RuntimeError(f"q4k_mk: error {rc}")
        return h2, y, inj2
