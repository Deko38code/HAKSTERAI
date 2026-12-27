import sys, torch
from safetensors.torch import save_file
s = torch.load(sys.argv[1], map_location="cpu", weights_only=True, mmap=True)
P = {k: v.contiguous() for k, v in s["parameters"].items()}
assert all(k.endswith((".lora_A.weight", ".lora_B.weight")) for k in P)
save_file(P, sys.argv[2], metadata={"format": "pt", "rank": "128", "alpha": "128", "step": str(s["optimizer_step"])})
print("saved", len(P), "tensors", sum(v.numel() for v in P.values()) * 2 / 1e9, "GB")
