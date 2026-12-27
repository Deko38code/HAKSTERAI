"""The drafter checkpoint's config and tensors (layer 0 and the rest)."""
import json, os
from safetensors import safe_open
DA = "/models/hf/meta-models__Muse-Glimmer-1.5-30B-NVFP4-assistant"
print(open(f"{DA}/config.json").read())
for f in sorted(os.listdir(DA)):
    if f.endswith(".json") and f != "config.json" and "index" not in f: print(f, open(f"{DA}/{f}").read()[:1500])
files = sorted(f for f in os.listdir(DA) if f.endswith(".safetensors"))
for fn in files:
    with safe_open(f"{DA}/{fn}", "pt") as f:
        for k in sorted(f.keys()):
            if "layers." in k and not k.startswith("layers.0."): continue
            t = f.get_slice(k)
            extra = ""
            if t.get_shape() == [] or (len(t.get_shape()) == 1 and t.get_shape()[0] <= 4):
                extra = str(f.get_tensor(k).float().tolist())
            print(fn, k, t.get_shape(), t.get_dtype(), extra)
