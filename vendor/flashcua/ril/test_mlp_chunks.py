"""The prefill MLP (4-bit GEMM, SiLU-multiply-quantize, 4-bit GEMM) on all tokens at once against token chunks whose intermediate stays in the L2 cache."""
import torch
from flashinfer.gemm import gemm_base as G
from vllm._custom_ops import scaled_fp4_quant
def main():
    d, bf = "cuda", torch.bfloat16; H, I = 5120, 17408; torch.manual_seed(0)
    r = G.get_cutlass_fp4_gemm_module(10, 3).cutlass_fp4_gemm_runner(); ws = G._get_stream_cache_buf("mm_fp4_workspace", G.DEFAULT_WORKSPACE_SIZE, torch.device(d))
    sf = lambda m, k: torch.full(((m + 127) // 128 * 128, (k // 16 + 3) // 4 * 4), 0x38, dtype=torch.uint8, device=d)
    w1, w2 = torch.randint(0, 256, (2 * I, H // 2), dtype=torch.uint8, device=d), torch.randint(0, 256, (H, I // 2), dtype=torch.uint8, device=d); s1, s2 = sf(2 * I, H), sf(H, I); al = torch.tensor([1e-4], device=d); gs = torch.tensor([100.0], device=d)
    def gemm(a, sa, w, sw, out, t=57): return r.forward([a, w.T, sa, sw.T, al, bf, out, 16, True, ws], tactic=t)
    def bench(f, n=20):
        for _ in range(3): f()
        torch.cuda.synchronize(); b = []
        for _ in range(3):
            s, e = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); s.record()
            for _ in range(n): f()
            e.record(); e.synchronize(); b.append(s.elapsed_time(e) / n * 1e3)
        return min(b)
    for M in (2112, 2560):
        a = torch.randint(0, 256, (M, H // 2), dtype=torch.uint8, device=d); out = torch.empty((M, H), dtype=bf, device=d)
        for parts in (1, 2, 3, 4):
            c = (M // parts + 127) // 128 * 128; g = torch.empty((c, 2 * I), dtype=bf, device=d); q = torch.empty((c, I // 2), dtype=torch.uint8, device=d); qs = sf(c, I)
            def f(t=57):
                for o in range(0, M, c):
                    n = min(c, M - o); gemm(a[o:o + n], sf1[:(n + 127) // 128 * 128], w1, s1, g[:n], t)
                    torch.ops._C.silu_and_mul_nvfp4_quant(q[:n], qs[:(n + 127) // 128 * 128].view(torch.float8_e4m3fn), g[:n], gs)
                    gemm(q[:n], qs[:(n + 127) // 128 * 128], w2, s2, out[o:o + n], t)
            sf1 = sf(M, H)
            for t in (57, 62, 16):
                try: print(f"M={M} chunks of {c:5d} tokens (x{parts}) variant {t}: {bench(lambda: f(t)):7.1f} us per MLP", flush=True)
                except Exception as ex: print(f"M={M} c={c} t={t} failed: {type(ex).__name__} {str(ex)[:200]}", flush=True)
if __name__ == "__main__": main()
