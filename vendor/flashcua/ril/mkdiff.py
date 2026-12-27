from pathlib import Path
import torch
R = f"{Path(__file__).resolve().parent}/out/runs/mk_dbg2/"
L = lambda n: torch.load(R + n, weights_only=False)
v, m = L("dbg_vllm_1.pt"), L("dbg_mk_1.pt")
for j, (a, b) in enumerate(zip(v["aux"], m["aux"])):
    x, y = a[0], b[0]; print(f"input of layer {j + 1}, row 0: |vllm| {x.norm():.3f} |mk| {y.norm():.3f} cos {torch.cosine_similarity(x, y, 0):.4f} rel {((x - y).norm() / x.norm()):.4f}")
w = L("view.pt"); print("aux", w["aux_layers"], "block", w["block_size"], "embed", {k: x for k, x in w["embed"].items() if k != "data"})
def show(d, pre="", depth=0):
    for k, x in d.items():
        if isinstance(x, dict) and "shape" in x:
            t = x.get("data"); s = ""
            if t is not None and t.is_floating_point(): s = f"mean|x| {t.float().abs().mean():.4g} max {t.float().abs().max():.4g}"
            elif t is not None: s = f"first {t.flatten()[:6].tolist()}"
            print(f"  {pre}{k}: {x['shape']} {x['dtype']} stride {x['stride']} off {x['offset']} {s}")
        elif isinstance(x, dict): show(x, pre + k + ".", depth + 1)
        else: print(f"  {pre}{k}: {x}")
for i in (0, 3): print("== layer", i); show(w["layers"][i])
for which in ("vllm", "mk"):
    for when in ("before", "after"):
        s = L(f"states_{which}_1_{when}.pt"); n = next(iter(s)); d = s[n]
        print(which, when, n, "group", d["group"], "cols", d["cols"], "slots", d["slots"], d["ssm_dtype"], "kv entries", d["n_kv"], "conv", tuple(d["conv"].shape), "|conv|", [round(float(c.float().norm()), 1) for c in d["conv"]], "|ssm|", [round(float(c.norm()), 1) for c in d["ssm"]])
