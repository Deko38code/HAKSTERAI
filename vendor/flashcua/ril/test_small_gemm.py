"""Every FlashInfer variant of the prefill matmuls at small token counts, against a float reference, with realistic values and scales."""
import torch
from flashinfer.gemm import gemm_base as G
from vllm._custom_ops import scaled_fp4_quant
def main():
    d, bf = "cuda", torch.bfloat16; torch.manual_seed(0); bad = {}
    ws = G._get_stream_cache_buf("mm_fp4_workspace", G.DEFAULT_WORKSPACE_SIZE, torch.device(d)); one = torch.tensor([1.0], device=d)
    Rc = G.get_cutlass_fp4_gemm_module(10, 3).cutlass_fp4_gemm_runner(); n_t = len(Rc.get_valid_tactics([None], None)); print("CUTLASS FP4 variants", n_t, flush=True)
    for name, N, K in (("gate_up", 34816, 5120), ("down", 5120, 17408)):
        W = (torch.randn(N, K, device=d) * 0.02).to(bf); w4, ws4 = scaled_fp4_quant(W, one * 2000, is_sf_swizzled_layout=True)
        for M in (1, 2, 7, 8, 9, 15, 16, 17, 19, 24, 31, 32, 33, 48, 64, 65, 100, 128, 129, 256, 512, 837):
            x = torch.randn(M, K, device=d).to(bf); a4, as4 = scaled_fp4_quant(x, one * 100, is_sf_swizzled_layout=True)
            al = torch.tensor([1 / (100 * 2000.)], device=d); ref = x.float() @ W.float().T
            res = {}
            for t in [-1, *range(n_t)]:
                out = torch.full((M, N), float("nan"), device=d, dtype=bf)
                try:
                    Rc.forward([a4, w4.T, as4.view(torch.uint8), ws4.view(torch.uint8).T, al, bf, out, 16, True, ws], tactic=t); torch.cuda.synchronize()
                    e = ((out.float() - ref).norm() / ref.norm()).item(); res[t] = e
                except Exception as ex: res[t] = f"error {str(ex)[:40]}"
            out = G.mm_fp4(a4, w4.T, as4, ws4.T, al, bf, None, backend="cute-dsl"); c = ((out.float() - ref).norm() / ref.norm()).item()
            b = [t for t, e in res.items() if isinstance(e, str) or not e < 1.5 * c + 1e-3]
            print(f"FP4 {name} M={M:4d}: cute-dsl error {c:.4f}; CUTLASS ok {len(res) - len(b)}/{len(res)}; wrong {[(t, res[t] if isinstance(res[t], str) else round(res[t], 3)) for t in b][:12]}", flush=True)
    for name, N, K in (("qkvz", 16384, 5120), ("out", 5120, 6144), ("qkv", 14336, 5120)):
        W = (torch.randn(N, K, device=d) * 0.02); sw, sx = W.abs().max() / 448, torch.tensor(4.5 / 448, device=d); w8 = (W / sw).to(torch.float8_e4m3fn)
        for M in (1, 8, 16, 19, 24, 32, 33, 64, 128, 256):
            x = torch.randn(M, K, device=d).clamp(-4.5, 4.5); x8 = (x / sx).to(torch.float8_e4m3fn); ref = x @ W.T; s = (sx * sw).reshape(1)
            out = torch.full((1, M, N), float("nan"), device=d, dtype=bf); line = {}
            for be, mk in (("cublas", lambda: G.get_gemm_module().cublas_fp8_gemm_runner()), ("cutlass", lambda: G.get_gemm_sm100_module_cutlass_fp8().cutlass_fp8_gemm_runner())):
                try:
                    r = mk(); inp = [x8[None], w8.T[None], one, s, bf, out, ws]
                    for t in r.get_valid_tactics(inp, None):
                        out.fill_(float("nan")); r.forward(inp, tactic=t); torch.cuda.synchronize(); line[(be, t)] = ((out[0].float() - ref).norm() / ref.norm()).item()
                except Exception as ex: line[(be, "x")] = f"{type(ex).__name__}: {str(ex)[:60]}"
            v = [e for e in line.values() if not isinstance(e, str)]; m = min(v) if v else 0
            print(f"FP8 {name} M={M:4d}: best error {m:.4f}; wrong {[(k, e if isinstance(e, str) else round(e, 3)) for k, e in line.items() if isinstance(e, str) or not e < 1.5 * m + 1e-3][:8]} of {len(line)}", flush=True)
if __name__ == "__main__": main()
