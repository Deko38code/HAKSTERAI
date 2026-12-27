"""The fused gated-residual kernel against the stock chain: the same numbers, and the time of a chain of boundaries."""
import ctypes as C
import os, sys, time, torch
sys.path.insert(0, "/kern")
import q4k
from vllm.models.qwen4_exp.nvidia.ops.hc import GatedSharedMoEOutput, hc_combine_norm
from vllm.models.qwen4_exp.nvidia.ops.cute_dsl.hc_down_silu import hc_down_silu
from vllm.models.qwen4_exp.nvidia.ops.cute_dsl.hc_up_gate_mix_small_m import hc_up_gate_mix_small_m
torch.manual_seed(0); D = "cuda"; B = torch.bfloat16
norm = (torch.randn(8192, device=D) * .1).to(B); down = torch.zeros(272, 8192, device=D, dtype=B); down[:260] = (torch.randn(260, 8192, device=D) * .03).to(B)
up = (torch.randn(8192, 256, device=D) * .1).to(B); w = q4k.HC(norm, down, up)

# This parked kernel has its own ABI. Keep the adapter here, outside the
# production megakernel. See Args and NWORD in parked/hc.cu.
lib = C.CDLL(os.environ["Q4K_LIB"])
lib.q4k_hc_small.argtypes = [C.c_void_p, C.c_int] + [C.c_void_p] * 14 + [C.c_float]
lib.q4k_hc_small.restype = C.c_int
acc = torch.zeros((2, 4, 8, 264), device=D, dtype=torch.int64)
count = torch.zeros(1, device=D, dtype=torch.int32)


def hc_small(h, out, shared, sgate, inj):
    h2, y, inj2 = torch.empty_like(h), torch.empty_like(out), torch.empty_like(inj)
    buffers = (h, out, shared, sgate, inj, w.norm, w.down, w.inj, w.up, h2, y, inj2, acc, count)
    result = lib.q4k_hc_small(torch.cuda.current_stream().cuda_stream, h.size(0),
                              *(t.data_ptr() if t is not None else None for t in buffers), 1e-6)
    if result:
        raise RuntimeError(f"q4k_hc_small launch failed: {result}")
    return h2, y, inj2


def stock(h, out, shared, sgate, inj):
    blk = GatedSharedMoEOutput(out, shared, sgate) if shared is not None else out
    h2, xn = hc_combine_norm(h, blk, inj, norm, 1e-6, 4); low, inj2 = hc_down_silu(xn, down, 256, 4)
    return h2, hc_up_gate_mix_small_m(low, xn, up), inj2


def ref(h, out, shared, sgate, inj):
    h, out = h.double(), out.double()
    if shared is not None: out = out + torch.sigmoid(sgate.double()) * shared.double()
    h2 = (h.view(-1, 4, 2048) + (2 * torch.sigmoid(inj.double() / 4))[:, :, None] * out[:, None]).to(B).double()
    x = h2 * torch.rsqrt(h2.square().mean(-1, keepdim=True) + 1e-6); x = (x * (1 + norm.double().view(4, 2048))).to(B).double()
    d = x.view(-1, 8192) @ down.double().T; low = d[:, :256] / 4; low = (low * torch.sigmoid(low)).to(B).double()
    return h2.view(-1, 8192), (torch.sigmoid(low @ up.double().T).view(-1, 4, 2048) * x).mean(1), d[:, 256:260]


err = lambda a, b: ((a.double() - b).norm() / b.norm()).item()
for T in (1, 2, 4, 6, 8):
    for sh in (False, True):
        bad = 0
        for rep in range(30):
            a = [(torch.randn(T, n, device=D) * s).to(B) for n, s in ((8192, 2.), (2048, 1.), (2048, .5), (1, 1.), (4, 1.))]
            if not sh: a[2] = a[3] = None
            r, n = ref(*a), hc_small(*a)
            e = [err(x, y) for x, y in zip(n, r)]
            bad += max(e) > .02 or not all(map(lambda z: z == z, e))
        s = [err(x, y) for x, y in zip(stock(*a), r)]
        print(f"T {T} shared {sh}: relative error of state, output, injection: fused " + " ".join(f"{x:.1e}" for x in e) + "   stock " + " ".join(f"{x:.1e}" for x in s) + f"   bad runs {bad} of 30", flush=True)


def chain(fn, T, n=200):
    h = (torch.randn(T, 8192, device=D)).to(B); out = (torch.randn(T, 2048, device=D)).to(B); sg = torch.zeros(T, 1, device=D, dtype=B); inj = torch.zeros(T, 4, device=D, dtype=B)
    best = 1e9
    for _ in range(8):
        torch.cuda.synchronize(); a, b = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
        gate = torch.ones(8192, 8192, device=D); gate = gate @ gate                         # the launches queue up behind this
        a.record(); hh, ii, yy = h, inj, out
        for _ in range(n): hh, yy, ii = fn(hh, yy, None, None, ii)
        b.record(); b.synchronize(); best = min(best, a.elapsed_time(b) / n * 1e3)
    return best


for T in (1, 4, 6, 8): print(f"T {T}: one boundary in a chain of 200: stock {chain(stock, T):.2f} us, fused {chain(hc_small, T):.2f} us", flush=True)
