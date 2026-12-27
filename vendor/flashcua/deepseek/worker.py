"""In the dev box: one engine that stays loaded (on the GPUs CUDA_VISIBLE_DEVICES gives it) and answers the job files dropped in /w/<name>/in.
    worker.py <name> '<json: LLM settings over live_d's, and "spec": false to go without DSpark>'
A job is a pickle of cases as replay_in.py takes them (ids with one placeholder per image, the images, max_tokens); the answers: greedy with its top choices, two samples."""
import io, json, os, pickle, sys, time, glob, traceback
sys.path.insert(0, "/dlive")
name, conf = sys.argv[1], json.loads(sys.argv[2] if len(sys.argv) > 2 else "{}")
from PIL import Image
from vllm import LLM, SamplingParams
M = "/models/hf/deepseek-ai__DeepSeek-V4.1-Flash-1214"
spec = conf.pop("spec", {"method": "dspark", "draft_sample_method": "probabilistic"})
sample = conf.pop("sample", {"temperature": 1.0, "top_p": 1.0})
kw = dict(model=M, tensor_parallel_size=len(os.environ["CUDA_VISIBLE_DEVICES"].split(",")), max_model_len=131072, limit_mm_per_prompt={"image": 64}, max_num_seqs=16,
          max_num_batched_tokens=4096, gpu_memory_utilization=0.92, speculative_config=spec or None); kw.update(conf)
t0 = time.time(); llm = LLM(**kw); tok = llm.get_tokenizer(); print(f"loaded in {time.time() - t0:.0f} s: {kw}; sampling {sample}", flush=True)
while True:
    jobs = sorted(glob.glob(f"/w/{name}/in/*.pkl"))
    if not jobs: time.sleep(1); continue
    j = jobs[0]; out = []; t = time.time()
    try:
        d = pickle.load(open(j, "rb")); C = d["cases"]
        P = [{"prompt_token_ids": c["ids"], "multi_modal_data": {"image": [Image.open(io.BytesIO(d["imgs"][k])).convert("RGB") for k in c["imgs"]]}} for c in C]
        G = llm.generate(P, [SamplingParams(temperature=0, max_tokens=c["max_tokens"], logprobs=5, skip_special_tokens=False) for c in C], use_tqdm=False)
        S = llm.generate(P, [SamplingParams(**sample, n=2, max_tokens=c["max_tokens"], skip_special_tokens=False) for c in C], use_tqdm=False)
        for c, g, s in zip(C, G, S):
            o = g.outputs[0]; steps = [[(tok.decode([x]), round(lp.logprob, 2)) for x, lp in sorted(st.items(), key=lambda y: -y[1].logprob)] for st in (o.logprobs or [])[:24]]
            out.append(dict(name=c["name"], turn=c["turn"], target=c["target"], live=c["live"], prompt=len(g.prompt_token_ids), greedy=o.text, steps=steps, samples=[x.text for x in s.outputs]))
        print(f"{os.path.basename(j)}: {len(C)} prompts in {time.time() - t:.0f} s", flush=True)
    except Exception: traceback.print_exc(); out = {"error": traceback.format_exc()}
    json.dump(out, open(j.replace("/in/", "/out/").replace(".pkl", ".json"), "w")); os.remove(j)
