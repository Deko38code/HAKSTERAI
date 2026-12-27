"""CUTLASS / cute-dsl FP4 matmuls at 64 tokens back to back, as in a prefill (quantize, matmul, SiLU + quantize, matmul, norm), nothing waiting in between."""
import sys, torch
from flashinfer.gemm import gemm_base as G
from vllm._custom_ops import scaled_fp4_quant
from vllm.models.qwen3_5.nvidia.ops.fused_norm_quant import gemma_add_rms_norm_quant
def main():
    d, bf = "cuda", torch.bfloat16; torch.manual_seed(0); H, I = 5120, 17408
    ws = G._get_stream_cache_buf("mm_fp4_workspace", G.DEFAULT_WORKSPACE_SIZE, torch.device(d)); one = torch.tensor([1.0], device=d)
    Rc = G.get_cutlass_fp4_gemm_module(10, 3).cutlass_fp4_gemm_runner(); n_t = len(Rc.get_valid_tactics([None], None))
    q = lambda W, g: scaled_fp4_quant(W, one * g, is_sf_swizzled_layout=True)
    w1, s1 = q((torch.randn(2 * I, H, device=d) * .02).to(bf), 2000.); w2, s2 = q((torch.randn(H, I, device=d) * .02).to(bf), 2000.); a1, a2 = torch.tensor([1 / 2e5], device=d), torch.tensor([1 / 2e5], device=d); gs = torch.tensor(100., device=d)
    def run(M, t1, t2, layers, poison):
        x = torch.randn(M, H, device=d).to(bf); outs = []
        for _ in range(layers):
            if poison: torch.full((M, 2 * I), float("nan"), device=d, dtype=bf)      # (freed at once: the next allocation finds NaNs in its memory)
            qx, sx = q(x, 100.); g = torch.empty((M, 2 * I), device=d, dtype=bf)
            mm = lambda a, sa, w, sw, al, out, t: G.mm_fp4(a, w.T, sa, sw.T, al, bf, out, backend="cute-dsl") if t is None else Rc.forward([a, w.T, sa.view(torch.uint8), sw.view(torch.uint8).T, al, bf, out, 16, True, ws], tactic=t)
            mm(qx, sx, w1, s1, a1, g, t1)
            r = torch.empty((M, I // 2), device=d, dtype=torch.uint8); rs = torch.empty_like(q(g[:, :I].contiguous(), 100.)[1]); torch.ops._C.silu_and_mul_nvfp4_quant(r, rs, g, gs)
            o = torch.empty((M, H), device=d, dtype=bf); mm(r, rs, w2, s2, a2, o, t2); x = (o / o.float().std().clamp(min=1e-6)).to(bf); outs.append(~o.isfinite().all())
        return torch.stack(outs)
    for M in (16, 32, 64, 128, 2112):
        bad = {}
        for t in [None, *range(n_t)]:
            f = torch.stack([run(M, t, t, 12, True) for _ in range(6 if M < 1000 else 2)]); n = int(f.any(1).sum())
            if n: bad["cute-dsl" if t is None else t] = n
        print(f"M={M}: variants with NaN output when run back to back: {bad if bad else 'none'} (of {n_t + 1})", flush=True)
if __name__ == "__main__": main()
