import glob, json, os
from transformers import AutoTokenizer
Q4 = "/models/hf/RedHatAI__Qwen4-35B-A3B-NVFP4"
cands = ["/models/ril/q38_27b_ril_nothink_s260_nvfp4"]
print("\n".join(cands))
a = AutoTokenizer.from_pretrained(Q4, trust_remote_code=True)
W = json.load(open("/ril/workload/workload.json"))["episodes"][:3]
for c in cands:
    try: b = AutoTokenizer.from_pretrained(c, trust_remote_code=True)
    except Exception as e: print(c, "cannot load", repr(e)[:200]); continue
    n = bad = t = 0
    for ep in W:
        for s in ep["steps"]:
            for k, v in s["segments"]:
                if k != "t": continue
                x, y = a.encode(v, allow_special_tokens=True), b.encode(v, add_special_tokens=False); n += 1; t += len(x); bad += x != y
            x, y = a.encode(s["recorded_final"], allow_special_tokens=True), b.encode(s["recorded_final"], add_special_tokens=False); n += 1; bad += x != y
    sp = ["<|im_start|>", "<|im_end|>", "<think>", "</think>", "<|vision_start|>", "<|vision_end|>", "<|image_pad|>", "<|endoftext|>"]
    print(c, type(b).__name__, "fast", b.is_fast, f"{n} segments, {t} tokens, {bad} differ; specials same:", [a.encode(z, allow_special_tokens=True) == b.encode(z, add_special_tokens=False) for z in sp])
