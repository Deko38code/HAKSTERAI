"""The fused QK-norm + RoPE kernel against Glimmer's reference code, on random qkv (bf16) for RoPE and NoPE layers."""
import torch
from vllm import _custom_ops as ops
from vllm.model_executor.layers.layernorm import RMSNorm
from vllm.model_executor.layers.rotary_embedding import get_rope
from vllm.config import VllmConfig, set_current_vllm_config

torch.manual_seed(0)
nq, nk, hd, s, eps = 32, 2, 128, 3.87, 1e-5
with set_current_vllm_config(VllmConfig()):
    norm = RMSNorm(hd, eps=eps, has_weight=False).cuda()
    rope = get_rope(hd, max_position=1 << 20, rope_parameters={"rope_theta": 500000.0, "rope_type": "default"}, is_neox_style=True).cuda()
for T in (1, 16, 2969):
    qkv = (torch.randn(T, (nq + 2 * nk) * hd, device="cuda") * 3).bfloat16()
    pos = torch.randint(0, 60000, (T,), device="cuda")
    for use_rope in (True, False):
        q, k, v = qkv.split([nq * hd, nk * hd, nk * hd], -1)
        rq = (norm(q.reshape(-1, hd)).reshape(-1, nq * hd) * s).to(v.dtype)
        rk = norm(k.reshape(-1, hd)).reshape(-1, nk * hd).to(v.dtype)
        if use_rope:
            rq, rk = rope.forward_native(pos, rq.clone(), rk.clone())
        f = qkv.clone()
        w = torch.ones(hd, device="cuda", dtype=torch.float32)
        ops.fused_qk_norm_rope(f, nq, nk, nk, hd, eps, w * s, w, rope.cos_sin_cache if use_rope else None, True, pos if use_rope else None)
        fq, fk, fv = f.split([nq * hd, nk * hd, nk * hd], -1)
        d = lambda a, b: ((a.float() - b.float()).abs().max().item(), ((a.float() - b.float()).norm() / b.float().norm()).item())
        print(f"T={T:5d} rope={use_rope!s:5}  q max/rel {d(fq, rq)}  k {d(fk, rk)}  v same {torch.equal(fv, v)}", flush=True)
