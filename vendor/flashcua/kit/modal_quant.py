"""Convert the official Qwen3.5-4B to NVFP4 with NVIDIA Model Optimizer, calibrated on the recorded
computer-use trajectory, and store it on the volume rt-vllm-models.

    KIT_GPU=L40S modal run modal_quant.py
"""
import os
from pathlib import Path

import modal

KIT = Path(__file__).resolve().parent
WORK = "/opt/work"
GPU = os.environ.get("KIT_GPU", "L40S")

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True,
                   ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
    .run_commands(f"/root/.local/bin/uv pip install --python {WORK}/.venv/bin/python nvidia-modelopt accelerate ninja "
                  f"|| {WORK}/.venv/bin/python -m ensurepip && {WORK}/.venv/bin/python -m pip install nvidia-modelopt accelerate ninja")
)
app = modal.App("rt-vllm-quant", image=image)
models = modal.Volume.from_name("rt-vllm-models", create_if_missing=True)

SCRIPT = r'''
import copy, glob, json, math, os, shutil, sys, time
import torch
from PIL import Image
from safetensors import safe_open
from safetensors.torch import save_file
from transformers import AutoModelForImageTextToText, AutoProcessor

SRC, OUT, EP = sys.argv[1], sys.argv[2], sys.argv[3]
NCAL = int(os.environ.get("NCAL", "40"))
t0 = time.time()
log = lambda *a: print(f"[quant {time.time()-t0:6.0f}s]", *a, flush=True)

import modelopt
import modelopt.torch.quantization as mtq
from modelopt.torch.export import export_hf_checkpoint
log("modelopt", modelopt.__version__, "torch", torch.__version__)

proc = AutoProcessor.from_pretrained(SRC)
model = AutoModelForImageTextToText.from_pretrained(SRC, dtype=torch.bfloat16, device_map="cuda")
model.eval()
log("loaded", type(model).__name__, sum(p.numel() for p in model.parameters()) / 1e9, "B params")

# ---- calibration: the agent's real requests (system prompt, one full-resolution screenshot, its recorded reply)
cfg = json.load(open("/kit/megakernel/../cua_prompt.json")) if os.path.exists("/kit/cua_prompt.json") else None
sysprompt = json.load(open(glob.glob("/opt/work/vllm/rt_bench/cua_prompt.json")[0]))["system_prompt"]
resp = json.load(open(f"{EP}/responses.json"))["model_responses"]
def smart(h, w, f=32, mx=16*16*4*12800):
    hb, wb = max(f, round(h/f)*f), max(f, round(w/f)*f)
    if hb*wb > mx:
        b = math.sqrt(h*w/mx); hb, wb = max(f, math.floor(h/b/f)*f), max(f, math.floor(w/b/f)*f)
    return hb, wb
batches = []
for i in range(min(NCAL, len(resp))):
    im = Image.open(f"{EP}/frame_{i:05d}.png").convert("RGB")
    h, w = smart(im.size[1], im.size[0]); im = im.resize((w, h))
    msgs = [{"role": "system", "content": [{"type": "text", "text": sysprompt}]},
            {"role": "user", "content": [{"type": "image", "image": im},
                                         {"type": "text", "text": "\nPlease generate the next move according to the UI screenshot, instruction and previous actions."}]},
            {"role": "assistant", "content": [{"type": "text", "text": resp[i]}]}]
    b = proc.apply_chat_template(msgs, tokenize=True, add_generation_prompt=False, return_dict=True, return_tensors="pt")
    batches.append({k: v.to("cuda") for k, v in b.items() if hasattr(v, "to")})
log("calibration samples", len(batches), "tokens in first", batches[0]["input_ids"].shape[-1])

def forward_loop(m):
    with torch.inference_mode():
        for j, b in enumerate(batches):
            m(**b)
    log("calibration forward done")

qcfg = copy.deepcopy(getattr(mtq, os.environ.get("QCFG", "NVFP4_DEFAULT_CFG")))
skip = ["*visual*", "*embed_tokens*", "*conv1d*", "*in_proj_a*", "*in_proj_b*", "*mtp*"]
if os.environ.get("QUANT_HEAD") != "1":
    skip.append("*lm_head*")
else:
    qcfg["quant_cfg"] = [r for r in qcfg["quant_cfg"] if "lm_head" not in str(r.get("quantizer_name", ""))]
qcfg["quant_cfg"] += [{"quantizer_name": pat, "enable": False} for pat in skip]
log("config", os.environ.get("QCFG", "NVFP4_DEFAULT_CFG"), "rules", len(qcfg["quant_cfg"]))
model = mtq.quantize(model, qcfg, forward_loop)
log("quantized")
os.makedirs(OUT, exist_ok=True)
with torch.inference_mode():
    export_hf_checkpoint(model, dtype=torch.bfloat16, export_dir=OUT)
log("exported", sorted(os.listdir(OUT)))

# ---- what the HF model class does not carry (the MTP head): copied through from the official weights
have = set()
for f in glob.glob(f"{OUT}/*.safetensors"):
    with safe_open(f, "pt") as s: have |= set(s.keys())
extra = {}
for f in sorted(glob.glob(f"{SRC}/*.safetensors")):
    with safe_open(f, "pt") as s:
        for k in s.keys():
            if k not in have and (k.startswith("mtp") or ".visual." in k):
                extra[k] = s.get_tensor(k)
if extra:
    save_file(extra, f"{OUT}/model-extra.safetensors", metadata={"format": "pt"})
    idx = f"{OUT}/model.safetensors.index.json"
    if os.path.exists(idx):
        d = json.load(open(idx)); d["weight_map"].update({k: "model-extra.safetensors" for k in extra}); json.dump(d, open(idx, "w"))
log("copied through", len(extra), "tensors:", sorted({k.split('.')[0] for k in extra}))
import collections
cnt = collections.Counter(("mtp" if k.startswith("mtp") else "visual" if ".visual." in k else "lm_head" if "lm_head" in k else "embed" if "embed_tokens" in k else "layers") for k in have | set(extra))
log("tensors in the export by part:", dict(cnt))
for f in os.listdir(SRC):
    if os.path.isfile(f"{SRC}/{f}") and not f.endswith(".safetensors") and f not in ("config.json", "model.safetensors.index.json") and not os.path.exists(f"{OUT}/{f}"):
        shutil.copy(f"{SRC}/{f}", f"{OUT}/{f}")
c = json.load(open(f"{OUT}/config.json")); s0 = json.load(open(f"{SRC}/config.json"))
tc, ts = c.get("text_config", c), s0.get("text_config", s0)
for k in ("mtp_num_hidden_layers",):
    if k in ts and k not in tc: tc[k] = ts[k]
json.dump(c, open(f"{OUT}/config.json", "w"), indent=1)
sz = sum(os.path.getsize(f) for f in glob.glob(f"{OUT}/*.safetensors")) / 1e9
log("done:", OUT, f"{sz:.2f} GB", sorted(os.listdir(OUT)))
'''


@app.function(gpu=GPU, cpu=8, memory=65536, timeout=3000, volumes={"/models": models})
def convert(name: str = "qwen35_4b_nvfp4_cua", quant_head: bool = False, ncal: int = 40,
            qcfg: str = "NVFP4_DEFAULT_CFG") -> str:
    import subprocess
    Path("/tmp/q.py").write_text(SCRIPT)
    os.environ["PATH"] = f"{WORK}/.venv/bin:" + os.environ["PATH"]
    os.environ["CUDA_HOME"] = f"{WORK}/.venv/lib/python3.12/site-packages/nvidia/cu13"
    env = dict(os.environ, NCAL=str(ncal), QUANT_HEAD="1" if quant_head else "0", HF_HUB_OFFLINE="1", QCFG=qcfg)
    p = subprocess.run([f"{WORK}/.venv/bin/python", "/tmp/q.py", f"{WORK}/model", f"/models/{name}", f"{WORK}/episode"],
                       env=env, capture_output=True, text=True)
    models.commit()
    return (p.stdout[-5000:] + "\n--- stderr ---\n" + p.stderr[-5000:])


@app.local_entrypoint()
def main():
    # name, quantize the LM head too, calibration samples, Model Optimizer config
    jobs = [("qwen35_4b_nvfp4_cua", False, 40, "NVFP4_DEFAULT_CFG"),     # 4-bit weights and activations (as PEAR)
            ("qwen35_4b_w4a16_cua", False, 40, "W4A16_NVFP4_CFG"),       # 4-bit weights, bf16 activations
            ("qwen35_4b_w4a16_head_cua", True, 40, "W4A16_NVFP4_CFG")]   # the same with a 4-bit LM head
    only = os.environ.get("QONLY")
    for out in convert.starmap([j for j in jobs if not only or j[0] in only.split(",")], return_exceptions=True):
        print("=" * 100); print(out)
