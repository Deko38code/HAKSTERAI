"""Distill the merged RIL model into the DFlash2 drafter (incoai/Qwen3.8-27B-DFlash2), laid out exactly as vLLM runs it.

vLLM (spec_decode/dflash, models/qwen3_dflash2.py): after the last verified position P the block is [x[P+1], mask x 7] at
flat positions P+1 .. P+8; every layer attends, without causality, to the block and to keys / values made from the
target's hidden states (outputs of layers 5, 19, 33, 47, 61) at positions <= P inside a 2,048 window. Mask k predicts
x[P+1+k]: the target's LM head gives 16 candidates, and the selector adds a score for every pair of neighbours.
Loss: KL from the target's distribution to the selector's conditional one (given the true previous token) and, for the
candidates, to the LM head's own.
"""
import argparse, json, math, os, random, sys, time
import torch, torch.nn as nn, torch.nn.functional as F, torch.utils.checkpoint
from safetensors import safe_open
from safetensors.torch import save_file, load_file
from transformers import AutoModelForImageTextToText, AutoProcessor
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from train_mtp import Data
# name: (learning rate, sequences per update, "reach" | "flat" step weights)
RECIPES = {"lr2e-5": (2e-5, 4, "reach"), "lr5e-5": (5e-5, 8, "reach")}
B, WIN = 8, 2040
t0 = time.time(); log = lambda *a: print(f"[df2 {time.time() - t0:6.0f}s]", *a, flush=True)


class Norm(nn.Module):
    def __init__(s, d, e=1e-6): super().__init__(); s.weight = nn.Parameter(torch.ones(d)); s.e = e
    def forward(s, x): y = x.float(); return (y * torch.rsqrt(y.pow(2).mean(-1, keepdim=True) + s.e) * s.weight.float()).to(x.dtype)


class Conv(nn.Module):
    def __init__(s, D, taps=2, g=16):
        super().__init__(); s.t, s.g, s.G = taps, g, D // g
        s.base_kernel = nn.Parameter(torch.zeros(2, taps, D)); s.kernel_projection = nn.Linear(D, 2 * taps * s.G, bias=False)
    def conv(s, x, c, side):                                     # x [N, B, D], c [N, B, taps, G]
        co = (s.base_kernel[side].view(s.t, s.G, s.g) + c.unsqueeze(-1)).flatten(-2); y = co[:, :, 0] * x
        for k in range(1, s.t): y = y + co[:, :, k] * F.pad(x[:, :-k], (0, 0, k, 0))
        return y
    def prepare(s, x): c = s.kernel_projection(x).view(*x.shape[:2], 2, s.t, s.G); return s.conv(x, c[:, :, 0], 0), c[:, :, 1]
    def finish(s, x, c): return s.conv(x, c, 1)


def rope(x, pos, theta=1e7):                                     # x [.., n, d], pos broadcastable to [.., n]
    d = x.shape[-1]; f = 1.0 / theta ** (torch.arange(0, d, 2, device=x.device, dtype=torch.float32) / d)
    a = pos[..., None].float() * f; c, s = torch.cat([a, a], -1).cos(), torch.cat([a, a], -1).sin(); y = x.float()
    return (y * c + torch.cat([-y[..., d // 2:], y[..., :d // 2]], -1) * s).to(x.dtype)


class Layer(nn.Module):
    def __init__(s, D, I, H, KV, d):
        super().__init__(); L = lambda i, o: nn.Linear(i, o, bias=False); s.H, s.KV, s.d = H, KV, d
        s.input_layernorm, s.post_attention_layernorm, s.attention_conv, s.mlp_conv = Norm(D), Norm(D), Conv(D), Conv(D)
        a = nn.Module(); a.q_proj, a.k_proj, a.v_proj, a.o_proj, a.q_norm, a.k_norm = L(D, H * d), L(D, KV * d), L(D, KV * d), L(H * d, D), Norm(d), Norm(d)
        m = nn.Module(); m.gate_proj, m.up_proj, m.down_proj = L(D, I), L(D, I), L(I, D); s.self_attn, s.mlp = a, m
    def kv(s, x, pos):                                           # x [.., D] -> [.., KV, d]
        a = s.self_attn; k = a.k_norm(a.k_proj(x).unflatten(-1, (s.KV, s.d))); return rope(k, pos[..., None]), a.v_proj(x).unflatten(-1, (s.KV, s.d))
    def forward(s, x, pos, Kc, Vc, ok):                          # x [N, B, D]; Kc, Vc [N, W, KV, d]; ok [N, W] context present
        a, r = s.self_attn, x; h, co = s.attention_conv.prepare(s.input_layernorm(x)); N = x.shape[0]
        q = rope(a.q_norm(a.q_proj(h).view(N, B, s.H, s.d)), pos[..., None]).view(N, B, s.KV, s.H // s.KV, s.d); k, v = s.kv(h, pos)
        K, V = torch.cat([Kc, k], 1), torch.cat([Vc, v], 1)
        with torch.autocast(x.device.type, enabled=False):
            w = torch.einsum("nbgrd,nlgd->ngrbl", q.float(), K.float()) / math.sqrt(s.d)
            w = w.masked_fill(~F.pad(ok, (0, B), value=True)[:, None, None, None], float("-inf")).softmax(-1)
        o = torch.einsum("ngrbl,nlgd->nbgrd", w.to(V.dtype), V).reshape(N, B, s.H * s.d)
        x = r + s.attention_conv.finish(a.o_proj(o), co)
        h, co = s.mlp_conv.prepare(s.post_attention_layernorm(x)); m = s.mlp
        return x + s.mlp_conv.finish(m.down_proj(F.silu(m.gate_proj(h)) * m.up_proj(h)), co)


class Draft(nn.Module):
    def __init__(s, c):
        super().__init__(); D = c["hidden_size"]; R = c["dflash_config"]["selector_rank"]; n = len(c["dflash_config"]["target_layer_ids"])
        s.fc = nn.Linear(n * D, D, bias=False); s.hidden_norm, s.norm = Norm(D), Norm(D)
        s.layers = nn.ModuleList([Layer(D, c["intermediate_size"], c["num_attention_heads"], c["num_key_value_heads"], c["head_dim"]) for _ in range(c["num_hidden_layers"])])
        z = nn.Module(); z.hidden_projection = nn.Linear(D, R, bias=False)
        z.predecessor_codebook, z.successor_codebook = nn.Parameter(torch.zeros(c["vocab_size"], R)), nn.Parameter(torch.zeros(c["vocab_size"], R)); s.candidate_selector = z
    def forward(s, aux, A, emb_bonus, emb_mask):
        """aux [L, n D]; A [N] anchors P; emb_bonus [N, D] of x[P+1]. Returns the block's 7 mask outputs [N, 7, D]."""
        N = A.shape[0]; lo = int((A.min() - WIN + 1).clamp(min=0)); hi = int(A.max()) + 1
        C = s.hidden_norm(s.fc(aux[lo:hi])); p = torch.arange(lo, hi, device=A.device)
        I = A[:, None] - torch.arange(WIN - 1, -1, -1, device=A.device)[None]; ok = I >= 0; I = (I - lo).clamp(min=0)
        x = torch.cat([emb_bonus[:, None], emb_mask[None, None].expand(N, B - 1, -1)], 1); pos = A[:, None] + 1 + torch.arange(B, device=A.device)[None]
        for l in s.layers:
            K, V = l.kv(C, p); x = torch.utils.checkpoint.checkpoint(l, x, pos, K[I], V[I], ok, use_reentrant=False) if s.training else l(x, pos, K[I], V[I], ok)
        return s.norm(x)[:, 1:]


def main():
    ap = argparse.ArgumentParser()
    for n, d in (("model", "/models/ril/q38_27b_ril_nothink_s260"), ("draft", "/models/hf/incoai__Qwen3.8-27B-DFlash2"), ("data", "/tmp/data"), ("out", "/models/ril/dflash2_v1"), ("bench", "")):
        ap.add_argument("--" + n, default=d)
    ap.add_argument("--anchors", type=int, default=256); ap.add_argument("--max-minutes", type=float, default=60); ap.add_argument("--eval-every", type=int, default=240)
    a = ap.parse_args(); dev = "cuda"; proc = AutoProcessor.from_pretrained(a.model); tok = proc.tokenizer
    rows = [json.loads(l) for l in open(a.data + "/seqs.jsonl")]; tr = [r for r in rows if r["split"] == "train"]; va = [r for r in rows if r["split"] == "val"]
    by = {}
    for r in tr: by.setdefault(r["task"], []).append(r)
    ht = sorted(by); random.Random(7).shuffle(ht); ht = set(ht[:36])          # the same validation sequences as train_mtp.py
    va = [next(r for r in va if r["task"] == t) for t in sorted({r["task"] for r in va})] + [by[t][0] for t in sorted(ht)]; tr = [r for r in tr if r["task"] not in ht]
    be = json.load(open(a.bench)) if a.bench else []
    model = AutoModelForImageTextToText.from_pretrained(a.model, dtype=torch.bfloat16, device_map=dev).eval().requires_grad_(False)
    lm = model.model.language_model; W = model.lm_head.weight; c = json.load(open(a.draft + "/config.json")); dc = c["dflash_config"]
    w0 = {k: v.float() for k, v in load_file(a.draft + "/model.safetensors").items()}; D = {}
    for n in ["untrained", *RECIPES]: D[n] = Draft(c).to(dev, torch.float32); D[n].load_state_dict(w0, strict=True)
    D["untrained"].requires_grad_(False).eval(); del w0
    mask_emb = lm.embed_tokens.weight[dc["mask_token_id"]]; aux = {}; seen = {}
    for j, i in enumerate(dc["target_layer_ids"]): lm.layers[i].register_forward_hook(lambda m, ar, o, j=j: aux.__setitem__(j, (o[0] if isinstance(o, tuple) else o)[0]))
    lm.register_forward_pre_hook(lambda m, ar, kw: seen.update(emb=kw["inputs_embeds"]), with_kwargs=True)
    log("loaded; recipes", RECIPES, "; drafter", round(sum(p.numel() for p in D["untrained"].parameters()) / 1e6), "M parameters; train/val/bench", len(tr), len(va), len(be))
    enc = lambda s: tok.encode(s, add_special_tokens=False)
    start, us = enc("<|im_start|>assistant\n<think>\n\n</think>\n\n"), enc("<|im_start|>user\n"); end_id, pad_id = tok.convert_tokens_to_ids("<|im_end|>"), tok.convert_tokens_to_ids("<|image_pad|>")

    def spans(L, last):
        out, n, i, live = [], len(start), 0, False
        while i < len(L):
            if L[i] == us[0] and L[i:i + len(us)] == us: live = False
            elif L[i] == pad_id: live = True
            elif L[i] == start[0] and L[i:i + n] == start:
                s = i + n; e = s
                while e < len(L) and L[e] != end_id: e += 1
                if live and e < len(L): out.append((s, e))
                i = e
            i += 1
        return out[-1:] if last else out

    def prepare(b, last, cap=None):
        with torch.no_grad(): h = model.model(**{k: v.to(dev) for k, v in b.items()}, use_cache=False).last_hidden_state[0]
        ids = b["input_ids"][0].to(dev); sp = spans(b["input_ids"][0].tolist(), last); A = [(p, e) for s, e in sp for p in range(s - 1, e - 1)]
        if cap and len(A) > cap: A = sorted(random.sample(A, cap))
        E = torch.tensor([e for _, e in A], device=dev); A = torch.tensor([p for p, _ in A], device=dev); X = torch.cat([aux[j] for j in range(len(aux))], -1)
        return ids, h, seen["emb"][0], X, A, E, sp

    def draft(m, X, emb, A):
        with torch.autocast(dev, torch.bfloat16): return m(X, A, emb[A + 1], mask_emb)

    def pair(m, prev, o, cand=None):                             # selector scores of every token (or of cand) after `prev`
        z = m.candidate_selector; q = z.predecessor_codebook[prev].float() * z.hidden_projection(o.float())
        return q @ z.successor_codebook.float().T if cand is None else torch.einsum("nr,ncr->nc", q, z.successor_codebook[cand].float())

    def losses(m, ids, h, o, A, E, how):
        tot, parts, reach = 0.0, [], torch.ones(A.shape[0], device=dev)
        for k in range(1, B):
            ok = A + k + 1 <= E
            if not ok.any(): parts.append((0., 0., 0)); continue
            with torch.no_grad(): T = (h[(A + k)[ok]] @ W.T).float(); lq = T.log_softmax(-1); q = lq.exp()
            u = (o[:, k - 1][ok].to(W.dtype) @ W.T).float(); f = (u + pair(m, ids[(A + k)[ok]], o[:, k - 1][ok])).log_softmax(-1)
            kl = (q * (lq - f)).sum(-1); ku = (q * (lq - u.log_softmax(-1))).sum(-1); w = reach[ok] if how == "reach" else 1.0
            tot = tot + ((kl + 0.3 * ku) * w).sum() / A.shape[0]
            with torch.no_grad():
                parts.append((kl.sum().item(), (T.argmax(-1) == f.argmax(-1)).sum().item(), int(ok.sum())))
                nr = torch.zeros_like(reach); nr[ok] = reach[ok] * torch.minimum(q, f.exp()).sum(-1); reach = nr
        return tot, parts

    @torch.no_grad()
    def evaluate(rows, name):
        st = {n: [0, 0, [[0, 0] for _ in range(B - 1)]] for n in D}; te = time.time()
        for b, last in loader(rows, False):
            ids, h, emb, X, A, E, sp = prepare(b, last); ok = torch.stack([A + k + 1 <= E for k in range(1, B)], 1)
            T = torch.stack([(h[(A + k).clamp(max=h.shape[0] - 1)] @ W.T).argmax(-1) for k in range(1, B)], 1)
            for n, m in D.items():
                m.eval(); o = torch.cat([draft(m, X, emb, a_) for a_ in A.split(256)]); prev = ids[A + 1]; dr = []
                for k in range(B - 1):                           # the server's greedy walk over 16 candidates
                    v, cand = (o[:, k].to(W.dtype) @ W.T).float().topk(dc["selector_top_k"], -1); j = (v + pair(m, prev, o[:, k], cand)).argmax(-1)
                    prev = cand.gather(1, j[:, None])[:, 0]; dr.append(prev)
                hit = (torch.stack(dr, 1) == T) & ok; r = st[n]; m.train(n != "untrained"); cum = hit.int().cumprod(1)
                for k in range(B - 1): r[2][k][0] += int(cum[:, k].sum()); r[2][k][1] += int(ok[:, k].sum())
                at = dict(zip(A.tolist(), cum.sum(1).tolist()))
                for s, e in sp:
                    p = s - 1
                    while p < e - 1: p += at[p] + 1; r[1] += 1
                    r[0] += e - s
        for n, r in st.items(): log(f"eval {name:6s} {n:10s}: {r[0] / max(r[1], 1):.3f} tokens per step | accepted at least k " + " ".join(f"{x / max(y, 1):.2f}" for x, y in r[2]))
        log(f"eval {name} took {time.time() - te:.0f}s"); return {n: r[0] / max(r[1], 1) for n, r in st.items()}

    loader = lambda rows, tr_: torch.utils.data.DataLoader(Data(rows, a.data + "/img", proc), batch_size=None, shuffle=tr_, num_workers=14, prefetch_factor=3)

    def save(n, tag):
        d = f"{a.out}/{tag}"; os.makedirs(d, exist_ok=True); json.dump(c, open(d + "/config.json", "w"), indent=1)
        save_file({k: v.detach().to(torch.bfloat16).cpu().contiguous() for k, v in D[n].state_dict().items()}, d + "/model.safetensors", metadata={"format": "pt"})

    hist = [{"seq": 0, "val": evaluate(va, "val"), "bench": evaluate(be, "bench")}]; best = (hist[0]["val"]["untrained"], "untrained", 0)
    opts = {n: torch.optim.AdamW(D[n].parameters(), lr=r[0], betas=(0.9, 0.98), weight_decay=0.0, fused=True) for n, r in RECIPES.items()}
    fresh = lambda: {n: [[0., 0, 0] for _ in range(B - 1)] for n in RECIPES}; run_s = fresh(); tl = time.time(); ntok = 0; i = -1; ep = 0
    while True:
        done = False
        for b, last in loader(tr, True):
            i += 1; prog = (time.time() - tl) / 60 / a.max_minutes
            if prog >= 1: done = True; break
            ids, h, emb, X, A, E, _ = prepare(b, last, a.anchors); ntok += ids.shape[0]
            for n, (lr0, acc, how) in RECIPES.items():
                loss, parts = losses(D[n], ids, h, draft(D[n], X, emb, A), A, E, how); (loss / acc).backward()
                for r, p in zip(run_s[n], parts): r[0] += p[0]; r[1] += p[1]; r[2] += p[2]
                if (i + 1) % acc == 0:
                    for g in opts[n].param_groups: g["lr"] = lr0 * min(1, (i + 1) / 120) * (0.5 * (1 + math.cos(math.pi * min(1, prog))) * 0.95 + 0.05)
                    torch.nn.utils.clip_grad_norm_(D[n].parameters(), 1.0); opts[n].step(); opts[n].zero_grad(set_to_none=True)
            if (i + 1) % 40 == 0:
                log(f"seq {i + 1} (pass {ep + 1}) kl at draft 1/4/7: " + " | ".join(f"{n} " + "/".join(f"{run_s[n][k][0] / max(run_s[n][k][2], 1):.3f}" for k in (0, 3, 6)) for n in RECIPES)
                    + f" | {ntok / (time.time() - tl):.0f} tok/s, peak {torch.cuda.max_memory_allocated() / 1e9:.0f} GB"); run_s = fresh()
            if (i + 1) % a.eval_every == 0:
                hist.append({"seq": i + 1, "val": evaluate(va, "val")}); n = max(RECIPES, key=lambda n: hist[-1]["val"][n])
                if hist[-1]["val"][n] > best[0]: best = (hist[-1]["val"][n], n, i + 1); save(n, "best")
                log("best so far:", best)
                if i + 1 >= 2 * a.eval_every and best[1] == "untrained": log("no gain: stopping"); done = True; break
        ep += 1
        if done: break
    hist.append({"seq": "end", "val": evaluate(va, "val"), "bench": evaluate(be, "bench")}); n = max(RECIPES, key=lambda n: hist[-1]["val"][n])
    if hist[-1]["val"][n] > best[0]: best = (hist[-1]["val"][n], n, "end"); save(n, "best")
    os.makedirs(a.out, exist_ok=True); json.dump({"best": best, "history": hist}, open(a.out + "/result.json", "w")); log("done", best)


if __name__ == "__main__":
    main()
