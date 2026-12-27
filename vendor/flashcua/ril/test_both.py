"""The fused vision kernels against the ops they replace: differences and times on a B300."""
import torch
from vllm.model_executor.layers import vit_fused_ops as F
def us(f, n=40):
    for _ in range(4): f()
    torch.cuda.synchronize(); s, e = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); s.record()
    for _ in range(n): f()
    e.record(); e.synchronize(); return s.elapsed_time(e) / n * 1e3
def main():
    d, bf, S, C, H, D = "cuda", torch.bfloat16, 8160, 1152, 16, 72; torch.manual_seed(0)
    ln = torch.nn.LayerNorm(C, eps=1e-6, device=d, dtype=bf); ln.weight.data = torch.randn(C, device=d).to(bf); ln.bias.data = (torch.randn(C, device=d) * .1).to(bf)
    x = (torch.randn(S, 1, C, device=d) * 3).to(bf); y = torch.randn(S, 1, C, device=d).to(bf)
    assert F.can_fuse_layer_norm(ln)
    r, o = F.add_layer_norm(x, y, ln); r0 = x + y; o0 = ln(r0)
    print(f"add+norm: sum equal {torch.equal(r, r0)}, norm differs in {(o != o0).float().mean().item():.2%} of values, max diff {(o.float() - o0.float()).abs().max().item():.4g} (bf16 step at 1: 0.0078)", flush=True)
    print(f"  time: separate {us(lambda: ln(x + y)):.1f} us, fused {us(lambda: F.add_layer_norm(x, y, ln)):.1f} us", flush=True)
    for bm in (1, 2, 4, 8):
        for nw in (4, 8, 16):
            res, out = torch.empty_like(x), torch.empty_like(x)
            f = lambda: F._add_layer_norm_kernel[((S + bm - 1) // bm,)](x, y, ln.weight, ln.bias, res, out, S, 1e-6, N=C, N0=1024, N1=128, ADD=True, BLOCK_M=bm, num_warps=nw)
            print(f"    rows per block {bm} warps {nw}: {us(f):.1f} us", flush=True)
    q = torch.randn(S, 3 * C, device=d).to(bf); c, s = torch.randn(S, D // 2, device=d).to(bf), torch.randn(S, D // 2, device=d).to(bf)
    from vllm.vllm_flash_attn.ops.triton.rotary import apply_rotary
    rot = lambda t, cc, ss: apply_rotary(t, cc, ss).to(t.dtype)
    def old():
        t = q.view(S, 1, 3, H, D).permute(1, 0, 2, 3, 4)[:, :, :2]; return rot(t.permute(2, 0, 1, 3, 4).reshape(2, S, H, D).contiguous(), c, s)
    a, b = old(), F.qk_rotary(q, c, s, H, D)
    print(f"reshape+rotary: equal {torch.equal(a, b)}, max diff {(a.float() - b.float()).abs().max().item():.4g}; time: separate {us(old):.1f} us, fused {us(lambda: F.qk_rotary(q, c, s, H, D)):.1f} us", flush=True)
    for bm in (4, 8, 16, 32):
        for nw in (1, 2, 4):
            out = torch.empty((2, S, H, D), dtype=bf, device=d)
            f = lambda: F._qk_rotary_kernel[((S + bm - 1) // bm, 2 * H)](q, c, s, out, S, 3 * C, D // 2, H=H, D2=D // 2, BLOCK_D=64, BLOCK_M=bm, num_warps=nw)
            print(f"    rows per block {bm} warps {nw}: {us(f):.1f} us", flush=True)


"""Tile shapes of the fused conv + prep kernel, timed on a B300 (outputs compared with the shipped shape)."""
from vllm.triton_utils import triton
from vllm.model_executor.layers.mamba.ops import fused_conv_post_conv as M
def main2():
    d = "cuda"; H, HV, K, V = 16, 48, 128, 128; Q = 2 * H * K + HV * V; torch.manual_seed(0); bf = torch.bfloat16
    w = (torch.randn(Q, 4, device=d) * 0.5).to(bf); A = torch.randn(HV, device=d); dt = torch.randn(HV, device=d).to(bf)
    for L in (2112, 2496):
        x = torch.randn(L, 16384, device=d).to(bf)[:, :Q]; ba = torch.randn(L, 2 * HV, device=d).to(bf); b, a = ba.chunk(2, -1)
        st = torch.randn(5, 10, Q, device=d).to(bf).transpose(-1, -2); slot = torch.tensor([3], dtype=torch.int32, device=d); hs = torch.tensor([True], device=d)
        ref = None
        for bt in (4, 8, 16, 32, 64):
            for nw in (2, 4, 8):
                q = torch.empty(L, H, K, dtype=bf, device=d); k = torch.empty_like(q); v = torch.empty(L, HV, V, dtype=bf, device=d); g = torch.empty(L, HV, device=d); be = torch.empty_like(g); s = st.clone()
                def f(): M._fused_conv_post_conv_kernel[(triton.cdiv(L, bt), H + HV)](x, w, s, slot, hs, a, b, A, dt, q, k, v, g, be, x.stride(0), w.stride(0), w.stride(1), st.stride(0), st.stride(1), st.stride(2), a.stride(0), b.stride(0), L, H=H, HV=HV, K=K, V=V, L2NORM_EPS=1e-6, OUTPUT_G_EXP=True, SOFTPLUS_THRESHOLD=20.0, BLOCK_T=bt, num_warps=nw)
                try:
                    f(); o = [t.clone() for t in (q, k, v, g, be)]
                    if ref is None: ref = o
                    for _ in range(3): f()
                    torch.cuda.synchronize(); t0, t1 = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); t0.record()
                    for _ in range(60): f()
                    t1.record(); t1.synchronize()
                    print(f"L={L} tokens per block {bt:3d} warps {nw}: {t0.elapsed_time(t1) / 60 * 1e3:6.1f} us  same {all(torch.equal(p, r) for p, r in zip(o, ref))}", flush=True)
                except Exception as ex: print(f"L={L} {bt} {nw} failed {str(ex)[:100]}", flush=True)


if __name__ == "__main__":
    main(); main2()
