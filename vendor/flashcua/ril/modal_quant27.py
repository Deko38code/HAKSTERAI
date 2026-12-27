"""Convert the merged RIL no-think 27B model to the format of nvidia/Qwen3.8-27B-NVFP4 with NVIDIA Model Optimizer,
calibrated on RIL prompts: NVFP4 weights and inputs for the MLPs and the LM head, FP8 for the attention and
linear-attention projections, everything else (vision tower, in_proj_a / in_proj_b, conv1d, norms, MTP head) bf16.

    modal run ril/modal_quant27.py
Writes /models/ril/q38_27b_ril_nothink_s260_nvfp4 on the volume rt-vllm-models.
"""
import os
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
KIT = HERE.parent / "kit"
WORK = "/opt/work"

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "ca-certificates")
    .add_local_dir(str(KIT), "/kit", copy=True,
                   ignore=["work", "results.tar.gz", "__pycache__", "wheels/*aarch64*", "modal_app.py"])
    .run_commands(f"KIT_NO_GPU=1 KIT_WORK={WORK} bash /kit/bringup.sh")
    .run_commands(f"/root/.local/bin/uv pip install --python {WORK}/.venv/bin/python nvidia-modelopt accelerate ninja "
                  f"|| {WORK}/.venv/bin/python -m ensurepip && {WORK}/.venv/bin/python -m pip install nvidia-modelopt accelerate ninja")
    .add_local_dir(str(HERE / "workload"), "/ril/workload")
)
app = modal.App("rt-ril-quant", image=image)
models = modal.Volume.from_name("rt-vllm-models")

SCRIPT = r'''
import collections, copy, glob, json, os, shutil, sys, time
import torch
from PIL import Image
from safetensors import safe_open
from safetensors.torch import save_file
from transformers import AutoModelForImageTextToText, AutoProcessor

SRC, OUT, WL = sys.argv[1], sys.argv[2], sys.argv[3]
STEPS = [int(x) for x in os.environ.get("CAL_STEPS", "0,1,3,5,7,16,24").split(",")]
t0 = time.time()
log = lambda *a: print(f"[quant {time.time()-t0:6.0f}s]", *a, flush=True)

# ---- calibration prompts first (CPU): RIL steps in the no-think format, each with its recorded reply
proc = AutoProcessor.from_pretrained(SRC)
work = json.load(open(f"{WL}/workload.json"))
pad = proc.tokenizer.convert_tokens_to_ids("<|image_pad|>")
batches = []
for k, ep in enumerate(work["episodes"]):
    for s in STEPS:
        if s >= len(ep["steps"]):
            continue
        st = ep["steps"][s]
        text = "".join(v if kind == "t" else "<|image_pad|>" for kind, v in st["segments"]) + st["recorded_final"] + "<|im_end|>"
        imgs = [Image.open(f"{WL}/{ep['frames'][v]}").convert("RGB").resize((1920, 1088)) for kind, v in st["segments"] if kind == "i"]
        b = proc(text=[text], images=imgs, return_tensors="pt")
        n = int((b["input_ids"] == pad).sum())
        assert n == 2040 * len(imgs), f"image tokens {n} for {len(imgs)} images (expected 2040 each)"
        batches.append(b)
log("calibration prompts", len(batches), "tokens min/max", min(b["input_ids"].shape[-1] for b in batches),
    max(b["input_ids"].shape[-1] for b in batches))

import modelopt
import modelopt.torch.quantization as mtq
from modelopt.torch.export import export_hf_checkpoint
log("modelopt", modelopt.__version__, "torch", torch.__version__, torch.cuda.get_device_name(0))

model = AutoModelForImageTextToText.from_pretrained(SRC, dtype=torch.bfloat16, device_map="cuda")
model.eval()
log("loaded", type(model).__name__, f"{sum(p.numel() for p in model.parameters()) / 1e9:.2f} B params")

def numerics(preset, name):
    return copy.deepcopy(next(r["cfg"] for r in preset["quant_cfg"] if r.get("quantizer_name") == name and "cfg" in r))
nvfp4 = numerics(mtq.NVFP4_DEFAULT_CFG, "*weight_quantizer")
nvfp4_in = numerics(mtq.NVFP4_DEFAULT_CFG, "*input_quantizer")
fp8 = numerics(mtq.FP8_DEFAULT_CFG, "*weight_quantizer")
fp8_in = numerics(mtq.FP8_DEFAULT_CFG, "*input_quantizer")
log("numerics: nvfp4", nvfp4, "| nvfp4 input", nvfp4_in, "| fp8", fp8, "| fp8 input", fp8_in)
rules = [{"quantizer_name": "*", "enable": False}]
for p in ("gate_proj", "up_proj", "down_proj"):
    rules += [{"quantizer_name": f"*mlp*{p}*weight_quantizer*", "cfg": nvfp4},
              {"quantizer_name": f"*mlp*{p}*input_quantizer", "cfg": nvfp4_in}]
for p in ("*self_attn*", "*linear_attn.in_proj_qkv*", "*linear_attn.in_proj_z*", "*linear_attn.out_proj*"):
    rules += [{"quantizer_name": p + "weight_quantizer", "cfg": fp8}, {"quantizer_name": p + "input_quantizer", "cfg": fp8_in}]
rules += [{"quantizer_name": p, "enable": False} for p in
          ("*linear_attn.conv1d*", "*linear_attn.in_proj_a*", "*linear_attn.in_proj_b*", "*visual*", "*vision_tower*", "*mtp*")]
rules += [{"quantizer_name": "*lm_head*weight_quantizer", "cfg": nvfp4}, {"quantizer_name": "*lm_head*input_quantizer", "cfg": nvfp4_in}]
qcfg = {"quant_cfg": rules, "algorithm": "max"}

def forward_loop(m):
    with torch.inference_mode():
        for j, b in enumerate(batches):
            m(**{k: v.to("cuda") for k, v in b.items() if hasattr(v, "to")})
            if j % 5 == 0:
                log("calibration forward", j + 1, "/", len(batches), f"peak {torch.cuda.max_memory_allocated() / 1e9:.0f} GB")

model = mtq.quantize(model, qcfg, forward_loop)
on = collections.Counter()
for n, mod in model.named_modules():
    for q in ("weight_quantizer", "input_quantizer"):
        qq = getattr(mod, q, None)
        if qq is not None and getattr(qq, "is_enabled", False):
            on[(n.split(".")[-1], q, str(getattr(qq, "num_bits", "?")))] += 1
log("enabled quantizers:", dict(on))
os.makedirs(OUT, exist_ok=True)
with torch.inference_mode():
    export_hf_checkpoint(model, dtype=torch.bfloat16, export_dir=OUT)
log("exported", sorted(os.listdir(OUT)))

# ---- what the HF model class does not carry (the MTP head), copied through from the merged weights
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
for f in os.listdir(SRC):
    if os.path.isfile(f"{SRC}/{f}") and not f.endswith(".safetensors") and f not in ("config.json", "model.safetensors.index.json") and not os.path.exists(f"{OUT}/{f}"):
        shutil.copy(f"{SRC}/{f}", f"{OUT}/{f}")
c = json.load(open(f"{OUT}/config.json")); s0 = json.load(open(f"{SRC}/config.json"))
tc, ts = c.get("text_config", c), s0.get("text_config", s0)
for k in ("mtp_num_hidden_layers", "mtp_use_dedicated_embeddings"):
    if k in ts and k not in tc: tc[k] = ts[k]
json.dump(c, open(f"{OUT}/config.json", "w"), indent=1)
kinds = collections.Counter()
import re
for f in glob.glob(f"{OUT}/*.safetensors"):
    with safe_open(f, "pt") as s:
        for k in s.keys():
            if ".visual." not in k:
                kinds[(re.sub(r"layers\.\d+\.", "layers.N.", k), str(s.get_slice(k).get_dtype()))] += 1
for (k, dt), v in sorted(kinds.items()):
    if any(x in k for x in ("layers.N.mlp.gate_proj", "layers.N.linear_attn.in_proj_qkv", "layers.N.self_attn.q_proj", "lm_head", "in_proj_a", "mtp.fc")):
        log(f"  {v:3d} {k} {dt}")
q = json.load(open(f"{OUT}/hf_quant_config.json"))["quantization"]
log("hf_quant_config:", q.get("quant_algo"), "kv", q.get("kv_cache_quant_algo"), "layers",
    collections.Counter(v.get("quant_algo") for v in (q.get("quantized_layers") or {}).values()), "exclude", q.get("exclude_modules"))
sz = sum(os.path.getsize(f) for f in glob.glob(f"{OUT}/*.safetensors")) / 1e9
log("done:", OUT, f"{sz:.2f} GB", sorted(os.listdir(OUT)))
'''


@app.function(gpu=os.environ.get("QGPU", "B300"), cpu=16, memory=196608, timeout=3000, volumes={"/models": models})
def convert(src: str, out: str, cal_steps: str) -> str:
    import shutil
    import subprocess
    Path("/tmp/q.py").write_text(SCRIPT)
    shutil.rmtree(out, ignore_errors=True)
    env = dict(os.environ, PATH=f"{WORK}/.venv/bin:" + os.environ["PATH"], HF_HUB_OFFLINE="1", CAL_STEPS=cal_steps,
               CUDA_HOME=f"{WORK}/.venv/lib/python3.12/site-packages/nvidia/cu13")
    p = subprocess.run([f"{WORK}/.venv/bin/python", "/tmp/q.py", src, out, "/ril/workload"], env=env, capture_output=True, text=True)
    models.commit()
    keep = [l for l in p.stdout.splitlines() if l.startswith("[quant")]
    return "\n".join(keep[-60:]) + "\n--- stderr tail ---\n" + p.stderr[-3500:] + f"\nrc={p.returncode}"


@app.local_entrypoint()
def main():
    print(convert.remote("/models/ril/q38_27b_ril_nothink_s260", "/models/ril/q38_27b_ril_nothink_s260_nvfp4",
                         os.environ.get("CAL_STEPS", "0,1,3,5,7,16,24")))
