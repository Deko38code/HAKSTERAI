"""Tile shapes of the fused conv + prep kernel, timed on a B300 (outputs compared with the shipped shape)."""
import torch
from vllm.triton_utils import triton
from vllm.model_executor.layers.mamba.ops import fused_conv_post_conv as M
def main():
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
if __name__ == "__main__": main()
