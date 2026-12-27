import torch
import vllm.model_executor.layers.fused_qk_norm_rope as F
def main():
    d, bf = "cuda", torch.bfloat16; torch.manual_seed(0); QH, KH, D, R = 24, 4, 256, 64
    cs = torch.randn(40000, R, device=d).to(bf); qw, kw = (torch.randn(D, device=d) * .3).to(bf), (torch.randn(D, device=d) * .3).to(bf)
    def us(f, n=40):
        for _ in range(4): f()
        torch.cuda.synchronize(); s, e = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); s.record()
        for _ in range(n): f()
        e.record(); e.synchronize(); return s.elapsed_time(e) / n * 1e3
    for L in (257, 2112, 2496):
        qkv = torch.randn(L, 14336, device=d).to(bf); qg, k = qkv[:, :QH * 2 * D], qkv[:, QH * 2 * D:QH * 2 * D + KH * D]; pos = torch.randint(0, 40000, (3, L), device=d)
        f = lambda: F.fused_qk_rmsnorm_rope_gate(qg, k, qw, kw, cs, pos, 1e-6, QH, KH, D, R, (11, 11, 10), 1.0)
        F.PREFILL_MIN_TOKENS = 1 << 30; ref = f(); t0 = us(f); F.PREFILL_MIN_TOKENS = 256
        for bt, nw in ((4, 4), (8, 4), (16, 4), (8, 8)):
            F.PREFILL_BLOCK_T = bt; out = f()
            print(f"L={L} rows {bt}: differing values q,k,gate {[f'{(a != b).float().mean().item():.4%}' for a, b in zip(out, ref)]} max diff {[round((a.float() - b.float()).abs().max().item(), 4) for a, b in zip(out, ref)]} time {us(f):.1f} us against {t0:.1f}", flush=True)
if __name__ == "__main__": main()
