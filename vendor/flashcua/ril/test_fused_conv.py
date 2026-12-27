"""The fused conv + prep kernel against the two kernels it replaces: bitwise outputs and state, and times, on a B300."""
import torch
from types import SimpleNamespace
from vllm.model_executor.layers.mamba.ops.causal_conv1d import causal_conv1d_fn
from vllm.model_executor.layers.mamba.ops.fused_conv_post_conv import fused_conv_post_conv, can_fuse_conv_post_conv
from vllm.third_party.flash_linear_attention.ops.fused_gdn_prefill_post_conv import fused_post_conv_prep
from vllm.models.qwen3_5.nvidia.ops.fused_gdn_gated_norm import fused_gdn_gated_rms_norm
def main():
    d = "cuda"; H, HV, K, V = 16, 48, 128, 128; Q = 2 * H * K + HV * V; torch.manual_seed(0); bf = torch.bfloat16
    w = (torch.randn(Q, 4, device=d) * 0.5).to(bf); A = torch.randn(HV, device=d); dt = torch.randn(HV, device=d).to(bf)
    def ms(f, n=30):
        for _ in range(3): f()
        torch.cuda.synchronize(); s, e = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); s.record()
        for _ in range(n): f()
        e.record(); e.synchronize(); return s.elapsed_time(e) / n * 1e3
    for L in (3, 17, 576, 2112, 2496):
        x = torch.randn(L, 16384, device=d).to(bf)[:, :Q]; ba = torch.randn(L, 2 * HV, device=d).to(bf); b, a = ba.chunk(2, -1)
        for has in (True, False):
            base = torch.randn(5, 10, Q, device=d).to(bf); slot = torch.tensor([3], dtype=torch.int32, device=d); hs = torch.tensor([has], device=d); qs = torch.tensor([0, L], dtype=torch.int32, device=d)
            s1, s2 = base.clone(), base.clone()
            def old(st):
                o = causal_conv1d_fn(x.transpose(0, 1), w, None, activation="silu", conv_states=st.transpose(-1, -2), has_initial_state=hs, cache_indices=slot, query_start_loc=qs).transpose(0, 1)
                return fused_post_conv_prep(conv_output=o, a=a, b=b, A_log=A, dt_bias=dt, num_k_heads=H, head_k_dim=K, head_v_dim=V, apply_l2norm=True, output_g_exp=True)
            def new(st): return fused_conv_post_conv(x, w, st.transpose(-1, -2), slot, hs, a, b, A, dt, H, K, V, output_g_exp=True)
            assert can_fuse_conv_post_conv(x, w, None, s1.transpose(-1, -2), K, V, "silu")
            o1, o2 = old(s1), new(s2)
            eq = [torch.equal(p, q) for p, q in zip(o1, o2)]; md = [float((p.float() - q.float()).abs().max()) for p, q in zip(o1, o2)]
            print(f"L={L} has_state={has}: q,k,v,g,beta equal {eq} max diff {[round(m, 6) for m in md]} state equal {torch.equal(s1, s2)} changed {not torch.equal(s1, base)} finite {all(bool(t.isfinite().all()) for t in o2)}", flush=True)
        print(f"   time: two kernels {ms(lambda: old(s1)):.1f} us, fused {ms(lambda: new(s2)):.1f} us", flush=True)
        if L > 2000:
            from flashinfer.norm import gemma_rmsnorm
            y = torch.randn(L, HV * V, device=d).to(bf); z = torch.randn(L, 16384, device=d).to(bf)[:, Q:]; wn = torch.ones(V, device=d).to(bf); sc = torch.tensor(0.01, device=d); o = torch.empty(L, HV * V, dtype=torch.float8_e4m3fn, device=d)
            print(f"   gated norm + FP8 quantization fused: {ms(lambda: fused_gdn_gated_rms_norm(x=y, z=z, weight=wn, out=o, eps=1e-5, num_v_heads=HV, head_v_dim=V, norm_before_gate=True, activation='silu', scale=sc)):.1f} us (separate kernels in the trace: 73 us)", flush=True)
if __name__ == "__main__": main()
