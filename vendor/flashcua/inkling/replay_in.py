"""Inside the container, with vLLM: each case's prompt, greedy with the top choices of each token, and sampled as live."""
import io, json, os, pickle, sys, time
C = json.loads(os.environ["REPLAY_CONF"])                  # (live_i's settings: this venv has no modal)
from PIL import Image
from vllm import LLM, SamplingParams
d = pickle.load(open(sys.argv[1], "rb")); eager_encoder = len(sys.argv) > 3 and sys.argv[3] == "eager-encoder"
cc = C["cc"]
if eager_encoder: cc = {}
t0 = time.time()
llm = LLM(model=C["model"], tensor_parallel_size=2, max_model_len=int(os.environ.get("REPLAY_MML", 131072)), limit_mm_per_prompt={"image": int(os.environ.get("REPLAY_IMAGES", 256))}, max_num_seqs=int(os.environ.get("REPLAY_SEQS", 16 if d.get("batch") else 1)), max_num_batched_tokens=int(os.environ.get("REPLAY_MNBT", 4096)),
          enable_prefix_caching=not os.environ.get("REPLAY_NO_PREFIX"),
          speculative_config=None if os.environ.get("REPLAY_NO_SPEC") else C["spec"], gpu_memory_utilization=0.93, compilation_config=cc)
print(f"loaded in {time.time() - t0:.0f} s; compilation config {cc}; speculative {not os.environ.get('REPLAY_NO_SPEC')}; seqs {llm.llm_engine.vllm_config.scheduler_config.max_num_seqs}; batched tokens {llm.llm_engine.vllm_config.scheduler_config.max_num_batched_tokens}; prefix cache {llm.llm_engine.vllm_config.cache_config.enable_prefix_caching}", flush=True)
tok = llm.get_tokenizer(); out = []
greedy = SamplingParams(temperature=0, max_tokens=16, logprobs=20 if d.get("fresh") else 5, skip_special_tokens=False)
live = SamplingParams(temperature=0.6, top_p=0.95, max_tokens=16, skip_special_tokens=False, seed=None)
seq = d.get("sequence", False)          # (a session in its order: the prefix cache fills as it did live; then its turns again, each alone)
def run(c, tag):
    ims = [Image.open(io.BytesIO(d["imgs"][k])).convert("RGB") for k in c["imgs"]]
    p = {"prompt_token_ids": c["ids"], "multi_modal_data": {"image": ims}}; t = time.time()
    g = llm.generate([p], greedy if c.get("max_tokens", 16) > 1 else SamplingParams(temperature=0, max_tokens=1), use_tqdm=False)[0]; o = g.outputs[0]
    steps = [[(tok.decode([t]), round(lp.logprob, 2)) for t, lp in sorted(st.items(), key=lambda x: -x[1].logprob)] for st in (o.logprobs or [])]
    samples = [] if seq else [llm.generate([p], live, use_tqdm=False)[0].outputs[0].text for _ in range(4 if d.get("fresh") else 6)]
    r = dict(name=c["name"] + tag, turn=c["turn"], target=c["target"], live=c["live"], prompt=len(g.prompt_token_ids), cached=g.num_cached_tokens, ms=round((time.time() - t) * 1e3), greedy=o.text, steps=steps, samples=samples)
    out.append(r); print(json.dumps({k: v for k, v in r.items() if k != "steps"}), flush=True)
if d.get("batch"):                      # (many prompts at once: greedy, then two samples each, as live)
    P = [{"prompt_token_ids": c["ids"], "multi_modal_data": {"image": [Image.open(io.BytesIO(d["imgs"][k])).convert("RGB") for k in c["imgs"]]}} for c in d["cases"]]
    t = time.time(); G = llm.generate(P, [SamplingParams(temperature=0, max_tokens=c["max_tokens"], logprobs=20 if c["max_tokens"] <= 16 else None, skip_special_tokens=False) for c in d["cases"]], use_tqdm=False)
    S = llm.generate(P, [SamplingParams(temperature=0.6, top_p=0.95, n=2, max_tokens=c["max_tokens"], skip_special_tokens=False) for c in d["cases"]], use_tqdm=False)
    print(f"{len(P)} prompts in {time.time() - t:.0f} s", flush=True)
    for c, g, sm in zip(d["cases"], G, S):
        o = g.outputs[0]; steps = [[(tok.decode([t]), round(lp.logprob, 2)) for t, lp in sorted(st.items(), key=lambda x: -x[1].logprob)] for st in (o.logprobs or [])]
        out.append(dict(name=c["name"], turn=c["turn"], target=c["target"], live=c["live"], prompt=len(g.prompt_token_ids), greedy=o.text, steps=steps, samples=[x.text for x in sm.outputs]))
    d["cases"] = []
for c in d["cases"]:
    if d.get("fresh"): llm.reset_prefix_cache()                  # (each prompt from nothing)
    run(c, " (in order)" if seq else "")
if seq:
    for c in d["cases"]:
        if c["name"] == "turn": llm.reset_prefix_cache(); run(c, " (alone)")
json.dump(out, open(sys.argv[2], "w"))
