"""A model directory with another MTP head: links to the base's files, its shards that hold mtp.* rewritten without them.
    python overlay_mtp.py <base dir> <mtp.safetensors> <out dir>"""
import json, os, sys
from safetensors import safe_open
from safetensors.torch import save_file
base, mtp, out = sys.argv[1:4]
os.makedirs(out, exist_ok=True)
idx = json.load(open(f"{base}/model.safetensors.index.json")); wm = idx["weight_map"]
with safe_open(mtp, "pt") as s: new = {k: s.get_tensor(k) for k in s.keys()}
old = {k for k in wm if k.startswith("mtp.")}
assert old == set(new), (sorted(old ^ set(new))[:6])
touched = {wm[k] for k in old}
for f in os.listdir(base):
    if f not in touched and f != "model.safetensors.index.json" and os.path.isfile(f"{base}/{f}"): os.symlink(f"{base}/{f}", f"{out}/{f}")
for f in touched:
    with safe_open(f"{base}/{f}", "pt") as s:
        T = {k: s.get_tensor(k) for k in s.keys()}
        for k in T:
            if k in new: assert T[k].shape == new[k].shape and T[k].dtype == new[k].dtype, k
        save_file({k: new.get(k, v) for k, v in T.items()}, f"{out}/{f}", metadata=s.metadata() or {"format": "pt"})
json.dump(idx, open(f"{out}/model.safetensors.index.json", "w"))
print(f"overlay: {len(new)} MTP tensors replaced in {sorted(touched)}")
