"""How well n NVFP4 pieces stand in for the drafter's bf16 kernel projections: the projection of real-scale activations."""
import os, sys, torch
os.environ.setdefault("GLD_LIB", os.environ.get("K_LIB", ""))
from gld import DCkpt, pieces, dequant
dev = "cuda"
ck = DCkpt("/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4-assistant", dev)
torch.manual_seed(0)
for l in range(5):
    for src in ("attention_conv", "mlp_conv"):
        w = ck(f"layers.{l}.{src}.kernel_projection.weight").to(dev)
        x = torch.randn(64, w.shape[1], device=dev).to(torch.bfloat16).float()
        ref = x @ w.float().t()
        r16 = ref.to(torch.bfloat16).float()
        out = []
        for n in (2, 3, 4):
            ps = pieces(w, n)
            wh = sum(dequant(q, sc, g) for q, sc, g in ps)
            y = x @ wh.t()
            out.append(f"n={n} out err {((y - ref).norm() / ref.norm()).item():.2e} (max {((y - ref).abs().max() / ref.abs().max()).item():.1e})")
        print(f"L{l} {src[:4]}: bf16 rounding of the output {((r16 - ref).norm() / ref.norm()).item():.2e}  " + "  ".join(out))
