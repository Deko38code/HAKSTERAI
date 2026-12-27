"""In the box, under torchrun --nproc-per-node 4: DeepSeek's own reference implementation (the checkpoint's inference/ folder) on the
histab.py cases, greedy, the forced answer prefix appended as tokens exactly as vLLM's continue_final_message renders it.
torchrun ... ref_run.py <ckpt dir> <cases.json> <case name> <modes> [check]   (check: only print the token ids of the first case per mode)"""
import json, os, sys
sys.path[:0] = ["/w/ref/inference", "/w/ref/encoding", "/w"]
CKPT, CASES, NAME, MODES = sys.argv[1:5]; CHECK = len(sys.argv) > 5
sys.argv = ["histab", "0", "/w/g3", CASES, NAME]; import histab
from transformers import AutoTokenizer
from encoding import encode_messages
from image_processor import TEXT, prepare_vl_inputs
from model import ModelArgs
def prompt_of(m, tok, args):
    lead = ""
    if m[-1]["role"] == "assistant": lead = m[-1]["content"]; m = m[:-1]
    prompt, media = encode_messages(m, thinking_mode="chat", return_multi_modal_data=True)
    tokens, types, images = prepare_vl_inputs(prompt, media["images"], tok, args)
    extra = tok.encode(lead, add_special_tokens=False)
    return tokens + extra, types + [TEXT] * len(extra), images
args = ModelArgs(**json.load(open("/w/ref/inference/config.json"))); args.temperature = 0; args.max_batch_size = 1; args.max_seq_len = 16384
tok = AutoTokenizer.from_pretrained(CKPT)
if CHECK:
    for mode in MODES.split(","):
        t, _, _ = prompt_of(histab.build(histab.cases[0], mode), tok, args); print(json.dumps(dict(name=mode, ids=t)))
    sys.exit()
import torch, torch.distributed as dist
from safetensors.torch import load_model
from model import Transformer
import generate as G
rank, ws = int(os.environ["RANK"]), int(os.environ["WORLD_SIZE"])
dist.init_process_group("nccl"); torch.cuda.set_device(int(os.environ["LOCAL_RANK"]))
torch.cuda.memory._set_allocator_settings("expandable_segments:True"); torch.set_default_dtype(torch.bfloat16); torch.set_num_threads(8); torch.manual_seed(33377335)
with torch.device("cuda"): model = Transformer(args, tok)
load_model(model, f"{CKPT}/model{rank}-mp{ws}.safetensors"); torch.set_default_device("cuda")
import model as MM
TOPKS = [int(x) for x in os.environ.get("TOPKS", "512").split(",")]; N = int(os.environ.get("N", "999"))
for c in histab.cases[:N]:
    for mode in MODES.split(","):
        tokens, types, images = prompt_of(histab.build(c, mode), tok, args)
        for k in TOPKS:
            for mod in model.modules():
                if isinstance(mod, MM.Indexer): mod.index_topk = k
            out = G.generate(model, [tokens], 12, tok.eos_token_id, [types], [images] if images else None)[0]
            if rank == 0: print(json.dumps(dict({kk: v for kk, v in c.items() if kk != "messages"}, name=f"{mode}@{k}", greedy=tok.decode(out), prompt_len=len(tokens), samples=[])), flush=True)
dist.destroy_process_group()
