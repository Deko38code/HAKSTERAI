"""Checkpoint facts for the q/k/v/gate fusion: names of the attention projections, and whether their global scales agree."""
import json, re, collections
from safetensors import safe_open
M = "/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4"
idx = json.load(open(f"{M}/model.safetensors.index.json"))["weight_map"]
pat = collections.Counter(re.sub(r"\d+", "N", k) for k in idx if re.search(r"(q_proj|gate_proj|k_proj)", k))
for k, n in sorted(pat.items()): print(n, k)
bad = 0
for L in range(52):
    vals = {}
    for pj in ("q_proj", "k_proj", "v_proj", "gate_proj"):
        cands = [k for k in idx if re.search(rf"layers\.{L}\.self_attn\.{pj}\.weight_scale_2$", k)]
        for k in cands:
            with safe_open(f"{M}/{idx[k]}", "pt") as f: vals[pj] = f.get_tensor(k).float().item()
    if len(set(vals.values())) != 1: bad += 1; print("layer", L, vals)
print("layers whose q/k/v/gate global scales differ:", bad)
