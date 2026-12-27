"""Merge the RIL LoRA adapter (rank 128, alpha 128: W += B A) into Qwen/Qwen3.8-27B on a Modal CPU machine.

    modal run ril/modal_merge.py

Reads  /models/hf/Qwen__Qwen3.8-27B  and  /models/ril/nothink_s260/lora.safetensors  on the volume rt-vllm-models,
writes /models/ril/q38_27b_ril_nothink_s260 (the base's shard layout, every other file copied).
"""
import json
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install("torch==2.8.0", index_url="https://download.pytorch.org/whl/cpu")
    .pip_install("safetensors", "numpy")
)
app = modal.App("rt-ril-merge", image=image)
models = modal.Volume.from_name("rt-vllm-models")


@app.function(cpu=32, memory=98304, timeout=5400, volumes={"/models": models})
def merge(base: str, lora: str, out: str, want_sha: dict) -> dict:
    import hashlib, os, shutil, time
    import torch
    from safetensors import safe_open
    from safetensors.torch import load_file, save_file

    t0 = time.time()
    torch.set_num_threads(32)
    L = load_file(lora)
    pairs = {k[: -len(".lora_A.weight")] for k in L if k.endswith(".lora_A.weight")}
    assert len(pairs) * 2 == len(L), (len(pairs), len(L))
    os.makedirs(out, exist_ok=True)
    idx = json.load(open(f"{base}/model.safetensors.index.json"))
    shards = sorted(set(idx["weight_map"].values()))
    done, stats, sha_ok = set(), [], {}
    for shard in shards:
        h = hashlib.sha256()
        with open(f"{base}/{shard}", "rb") as f:
            while chunk := f.read(1 << 24):
                h.update(chunk)
        sha_ok[shard] = h.hexdigest() == want_sha.get(shard)
        with safe_open(f"{base}/{shard}", "pt") as f:
            meta = f.metadata()
        T = load_file(f"{base}/{shard}")
        for name in list(T):
            mod = name[: -len(".weight")] if name.endswith(".weight") else None
            if mod in pairs:
                W = T[name]
                A, B = L[mod + ".lora_A.weight"].float(), L[mod + ".lora_B.weight"].float()
                assert W.dtype == torch.bfloat16 and W.shape == (B.shape[0], A.shape[1]), (name, W.shape, A.shape, B.shape)
                D = B @ A                              # alpha / rank = 1
                exact = W.float() + D
                M = exact.to(torch.bfloat16)
                # how much of the update survives bf16 rounding of the merged weight
                err = (M.float() - exact).norm().item()
                stats.append((mod, W.float().norm().item(), D.norm().item(), err, (M != W).float().mean().item()))
                T[name] = M
                done.add(mod)
        save_file(T, f"{out}/{shard}", metadata=meta or {"format": "pt"})
        print(f"[{time.time() - t0:6.0f}s] {shard}: {len(T)} tensors, base sha256 matches the trained revision: {sha_ok[shard]}", flush=True)
        del T
    assert done == pairs, sorted(pairs - done)[:5]
    for f in os.listdir(base):
        p = f"{base}/{f}"
        if os.path.isfile(p) and not f.endswith(".safetensors"):
            shutil.copy(p, f"{out}/{f}")
    json.dump({"base": "Qwen/Qwen3.8-27B rev 1d4bf0f2ff6012fd82039f2fa52739d0dd7c60c0", "adapter": lora, "rank": 128,
               "alpha": 128, "merged_modules": len(done), "base_sha256_ok": sha_ok},
              open(f"{out}/ril_merge.json", "w"), indent=1)
    models.commit()
    kinds = {}
    for mod, wn, dn, err, changed in stats:
        k = mod.split(".")[-1]
        a = kinds.setdefault(k, [0, 0.0, 0.0, 0.0, 0.0])
        a[0] += 1; a[1] += wn; a[2] += dn; a[3] += err; a[4] += changed
    return {"seconds": time.time() - t0, "merged": len(done), "sha_ok": sha_ok,
            "kinds": {k: {"n": a[0], "base_norm": a[1] / a[0], "delta_norm": a[2] / a[0], "rounding_err_norm": a[3] / a[0],
                          "elements_changed": a[4] / a[0]} for k, a in kinds.items()},
            "files": sorted(os.listdir(out))}


@app.local_entrypoint()
def main():
    want = json.loads((HERE / "base_rev_1d4bf0f2_sha256.json").read_text())
    r = merge.remote("/models/hf/Qwen__Qwen3.8-27B", "/models/ril/nothink_s260/lora.safetensors",
                     "/models/ril/q38_27b_ril_nothink_s260", want)
    (HERE / "merge_result.json").write_text(json.dumps(r, indent=1))
    print(f"merged {r['merged']} modules in {r['seconds']:.0f}s; base shards matching the trained revision: "
          f"{sum(r['sha_ok'].values())}/{len(r['sha_ok'])}")
    print(f"{'module':14s} {'n':>3s} {'|W|':>9s} {'|BA|':>9s} {'|BA|/|W|':>9s} {'rounding/|BA|':>14s} {'changed':>8s}")
    for k, v in sorted(r["kinds"].items()):
        print(f"{k:14s} {v['n']:3d} {v['base_norm']:9.2f} {v['delta_norm']:9.3f} {v['delta_norm'] / v['base_norm']:9.4f} "
              f"{v['rounding_err_norm'] / v['delta_norm']:14.3f} {v['elements_changed']:8.2%}")
