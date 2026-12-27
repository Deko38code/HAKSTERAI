"""The merged residual kernels against PyTorch and against vLLM's chain: errors, equal repeats, time."""
import os, sys, torch
sys.path.insert(0, "/kern"); import hcp
D, B = "cuda", torch.bfloat16; torch.manual_seed(0); R = lambda *s, k=1.: (torch.randn(*s, device=D) * k).to(B)
norm, wd, wu = R(8192, k=.1), R(260, 8192, k=.02), R(8192, 256, k=.1); pd, pu = hcp.pack_down(wd), hcp.pack_up(wu); err = lambda a, b: ((a.double() - b.double()).norm() / b.double().norm()).item()
print(torch.cuda.get_device_name(), "shared memory", hcp.lib().smem)
def ref(h, out, inj, sh, sg):
    o = out.double() + (torch.sigmoid(sg.double())[:, None] * sh.double() if sh is not None else 0); M = h.shape[0]
    h2 = (h.double().view(M, 4, 2048) + (2 * torch.sigmoid(inj.double() / 4) if inj is not None else torch.ones(M, 4, device=D, dtype=torch.float64))[:, :, None] * o[:, None]).to(B).double()
    x = h2 * torch.rsqrt(h2.square().mean(-1, keepdim=True) + 1e-6); x = x * (1 + norm.double().view(4, 2048)); d = x.view(M, 8192) @ wd.double().T; low = torch.nn.functional.silu(d[:, :256] / 4).to(B).double()
    return h2.view(M, 8192), (torch.sigmoid(low @ wu.double().T).view(M, 4, 2048) * x).mean(1), d[:, 256:]
for M in (2080, 130, 64, 3300, 1):
    h, out, inj, sh, sg = R(M, 8192, k=2.), R(M, 2048), R(M, 4), R(M, 2048), R(M)
    for s in (False, True):
        a = (h, out, inj, norm, pd, pu) + ((sh, sg) if s else ()); n = hcp.boundary(*a); torch.cuda.synchronize(); r = ref(h, out, inj, sh if s else None, sg); e = [err(x, y) for x, y in zip(n, r)]
        uneq = sum(not all(torch.equal(x, y) for x, y in zip(hcp.boundary(*a), n)) for _ in range(20))
        print(f"M {M} shared expert {s}: state {e[0]:.1e} output {e[1]:.1e} injection {e[2]:.1e} | repeats that differ {uneq} of 20 | {'ok' if max(e) < 1e-2 and not uneq else 'BAD'}", flush=True)
def time(fn, n=60):
    best = 1e9
    for _ in range(5):
        torch.cuda.synchronize(); g = torch.ones(8192, 8192, device=D); g = g @ g; a, b = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); a.record()
        for _ in range(n): fn()
        b.record(); b.synchronize(); best = min(best, a.elapsed_time(b) / n * 1e3)
    return best
try:
    from vllm.models.qwen4_exp.nvidia.ops import hc as S
    up = getattr(S, "hc_up_gate_mix_tcgen05", None)
except Exception as ex: S = None; print("no stock ops:", repr(ex)[:300])
for M in (2080, 2176, 3300, 1024):
    h, out, inj = R(M, 8192, k=2.), R(M, 2048), R(M, 4); buf = None
    t = {k: time(lambda: hcp.boundary(h, out, inj, norm, pd, pu, which=w)) for k, w in (("all", 7), ("A", 1), ("C", 2), ("B", 4))}
    print(f"M {M}: merged {t['all']:.1f} us a boundary (A alone {t['A']:.1f}, C {t['C']:.1f}, B {t['B']:.1f})", flush=True)
    if S and up:
        def stock():
            h2, xn = S.hc_combine_norm(h, out, inj, norm, 1e-6, 4); low, ij = S.hc_down_silu_sm100(xn, wd); return h2, up(low, xn, wu), ij
        n = stock(); r = ref(h, out, inj, None, None); e = [err(x, y) for x, y in zip(n, r)]
        c = lambda: S.hc_combine_norm(h, out, inj, norm, 1e-6, 4); h2, xn = c(); low, _ = S.hc_down_silu_sm100(xn, wd)
        print(f"        stock {time(stock):.1f} us (combine + norm {time(c):.1f}, down {time(lambda: S.hc_down_silu_sm100(xn, wd)):.1f}, up {time(lambda: up(low, xn, wu)):.1f}); its errors: state {e[0]:.1e} output {e[1]:.1e} injection {e[2]:.1e}", flush=True)
