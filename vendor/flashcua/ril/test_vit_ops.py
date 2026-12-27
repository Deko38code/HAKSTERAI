"""The fused vision kernels against the ops they replace: differences and times on a B300."""
import torch
from vllm.model_executor.layers import vit_fused_ops as F
from vllm.model_executor.layers.rotary_embedding.common import ApplyRotaryEmb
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
    q = torch.randn(S, 3 * C, device=d).to(bf); c, s = torch.randn(S, D // 2, device=d), torch.randn(S, D // 2, device=d)
    rot = ApplyRotaryEmb(enforce_enable=True)
    def old():
        t = q.view(S, 1, 3, H, D).permute(1, 0, 2, 3, 4)[:, :, :2]; return rot(t.permute(2, 0, 1, 3, 4).reshape(2, S, H, D).contiguous(), c, s)
    a, b = old(), F.qk_rotary(q, c, s, H, D)
    print(f"reshape+rotary: equal {torch.equal(a, b)}, max diff {(a.float() - b.float()).abs().max().item():.4g}; time: separate {us(old):.1f} us, fused {us(lambda: F.qk_rotary(q, c, s, H, D)):.1f} us", flush=True)
    for bm in (4, 8, 16, 32):
        for nw in (1, 2, 4):
            out = torch.empty((2, S, H, D), dtype=bf, device=d)
            f = lambda: F._qk_rotary_kernel[((S + bm - 1) // bm, 2 * H)](q, c, s, out, S, 3 * C, D // 2, H=H, D2=D // 2, BLOCK_D=64, BLOCK_M=bm, num_warps=nw)
            print(f"    rows per block {bm} warps {nw}: {us(f):.1f} us", flush=True)
if __name__ == "__main__": main()
