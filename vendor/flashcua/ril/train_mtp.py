"""Distill the merged RIL model into its MTP head, unrolled exactly as vLLM drafts with it.

vLLM (spec_decode/autoregressive): at the last verified position P the head takes the target's final hidden state h[P]
and the embedding of x[P+1], at P's rotary position, and predicts x[P+2]; draft step k then takes the head's own output
and the embedding of x[P+k], at position P+k-1. Its attention sees the prefix (entries from the target's true hidden
states, positions <= P) and its own chain. The loss is the KL divergence from the target's distribution at every step.
"""
import argparse, json, math, os, random, time
import torch, torch.nn as nn, torch.nn.functional as F
from PIL import Image
from safetensors.torch import save_file
from safetensors import safe_open
from transformers import AutoModelForImageTextToText, AutoProcessor
from transformers.models.qwen3_5.modeling_qwen3_5 import Qwen3_5RMSNorm, apply_rotary_pos_emb

# name: (learning rate, sequences per update, weight of draft step k: "decay" 0.9^k, "reach" the chance that the chain got there)
RECIPES = {"lr1e-5": (1e-5, 8, "decay"), "lr1e-5-reach": (1e-5, 8, "reach"), "lr3e-6": (3e-6, 8, "decay"), "lr3e-5-big": (3e-5, 16, "reach")}
t0 = time.time()
log = lambda *a: print(f"[mtp {time.time() - t0:6.0f}s]", *a, flush=True)


class Head(nn.Module):
    def __init__(s, c):
        super().__init__()
        D, e = c.hidden_size, c.rms_norm_eps
        s.H, s.KV, s.d = c.num_attention_heads, c.num_key_value_heads, getattr(c, "head_dim", None) or D // c.num_attention_heads
        L = lambda i, o: nn.Linear(i, o, bias=False)
        s.pre_fc_norm_embedding, s.pre_fc_norm_hidden, s.fc = Qwen3_5RMSNorm(D, e), Qwen3_5RMSNorm(D, e), L(2 * D, D)
        b = nn.Module(); b.input_layernorm, b.post_attention_layernorm = Qwen3_5RMSNorm(D, e), Qwen3_5RMSNorm(D, e)
        a = nn.Module(); a.q_proj, a.k_proj, a.v_proj, a.o_proj = L(D, 2 * s.H * s.d), L(D, s.KV * s.d), L(D, s.KV * s.d), L(s.H * s.d, D)
        a.q_norm, a.k_norm = Qwen3_5RMSNorm(s.d, e), Qwen3_5RMSNorm(s.d, e)
        m = nn.Module(); m.gate_proj, m.up_proj, m.down_proj = L(D, c.intermediate_size), L(D, c.intermediate_size), L(c.intermediate_size, D)
        b.self_attn, b.mlp = a, m
        s.layers = nn.ModuleList([b]); s.norm = Qwen3_5RMSNorm(D, e)

    def mix(s, h, emb):
        return s.fc(torch.cat([s.pre_fc_norm_embedding(emb), s.pre_fc_norm_hidden(h)], -1))

    def kv(s, x, cos, sin):                      # x [n, D] normed -> keys, values [KV, n, d]
        a, n = s.layers[0].self_attn, x.shape[0]
        k = a.k_norm(a.k_proj(x).view(n, s.KV, s.d)).transpose(0, 1); v = a.v_proj(x).view(n, s.KV, s.d).transpose(0, 1)
        return rot(k, cos, sin), v

    def forward(s, h, emb1, cos, sin, A, steps, emb_at, want):
        """h, emb1 [L, D]: target hidden at p, embedding of x[p+1]. A [N] anchors. emb_at(k) [N, D]: embedding of x[A+k].
        Yields the head's output after each draft step."""
        b = s.layers[0]; a = b.self_attn
        x = s.mix(h, emb1); xn = b.input_layernorm(x)
        K, V = s.kv(xn, cos, sin); L = x.shape[0]; rep = s.H // s.KV
        ahead = torch.arange(L, device=x.device)[None] > A[:, None]        # [N, L]
        Kc, Vc = [], []; xs = x[A]; outs = []
        for k in range(1, steps + 1):
            p = A + k - 1
            if k > 1:
                xs = s.mix(outs[-1], emb_at(k))
            n = b.input_layernorm(xs); N = n.shape[0]
            c, si = cos[p.clamp(max=L - 1)], sin[p.clamp(max=L - 1)]
            q, gate = torch.chunk(a.q_proj(n).view(N, s.H, 2 * s.d), 2, -1)
            q = rot(a.q_norm(q).transpose(0, 1), c, si)                    # [H, N, d]
            qg = q.view(s.KV, rep, N, s.d)
            if k > 1:
                kk, vv = s.kv(n, c, si); Kc.append(kk); Vc.append(vv)
                KC, VC = torch.stack(Kc, 2), torch.stack(Vc, 2)            # [KV, N, k-1, d]
            with torch.autocast(x.device.type, enabled=False):             # attention scores in fp32
                w = torch.einsum("grnd,gld->grnl", qg.float(), K.float()) / math.sqrt(s.d)
                w = w.masked_fill(ahead, float("-inf"))
                if k > 1:
                    w = torch.cat([w, torch.einsum("grnd,gnjd->grnj", qg.float(), KC.float()) / math.sqrt(s.d)], -1)
            w = w.softmax(-1).to(V.dtype)
            o = torch.einsum("grnl,gld->grnd", w[..., :L], V)
            if k > 1: o = o + torch.einsum("grnj,gnjd->grnd", w[..., L:], VC)
            o = o.reshape(s.H, N, s.d).transpose(0, 1).reshape(N, -1) * torch.sigmoid(gate.reshape(N, -1))
            y = xs + a.o_proj(o)
            z = b.post_attention_layernorm(y); m = b.mlp
            y = y + m.down_proj(F.silu(m.gate_proj(z)) * m.up_proj(z))
            outs.append(s.norm(y))
        return outs


def rot(x, cos, sin):                            # x [.., n, d], cos/sin [n, d]
    return apply_rotary_pos_emb(x[None], x[None], cos[None], sin[None])[0][0]


class Data(torch.utils.data.Dataset):
    def __init__(s, rows, img, proc): s.r, s.img, s.proc = rows, img, proc
    def __len__(s): return len(s.r)
    def __getitem__(s, i):
        torch.set_num_threads(1); r = s.r[i]
        ims = [Image.open(r.get("dir", s.img) + "/" + n).convert("RGB").resize((1920, 1088)) for n in r["images"]]
        b = s.proc(text=[r["text"]], images=ims, return_tensors="pt")
        return {k: v for k, v in b.items() if hasattr(v, "to")}, r.get("last_only", False)


def main():
    ap = argparse.ArgumentParser()
    for n, d in (("model", "/models/ril/q38_27b_ril_nothink_s260"), ("data", "/tmp/data"), ("out", "/models/ril/mtp_v1"), ("bench", "")):
        ap.add_argument("--" + n, default=d)
    ap.add_argument("--steps", type=int, default=8); ap.add_argument("--anchors", type=int, default=640); ap.add_argument("--lr", type=float, default=5e-5)
    ap.add_argument("--accum", type=int, default=2); ap.add_argument("--max-minutes", type=float, default=60); ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()
    dev = "cuda"; proc = AutoProcessor.from_pretrained(a.model); tok = proc.tokenizer
    rows = [json.loads(l) for l in open(a.data + "/seqs.jsonl")]
    tr = [r for r in rows if r["split"] == "train"]; va = [r for r in rows if r["split"] == "val"]
    # validation: one sequence from each of 42 held-out tasks (the 24-sequence split covers only 6)
    by = {}
    for r in tr: by.setdefault(r["task"], []).append(r)
    ht = sorted(by); random.Random(7).shuffle(ht); ht = set(ht[:36])
    va = [next(r for r in va if r["task"] == t) for t in sorted({r["task"] for r in va})] + [by[t][0] for t in sorted(ht)]
    tr = [r for r in tr if r["task"] not in ht]
    if a.limit: tr, va = tr[: a.limit], va[:2]
    be = json.load(open(a.bench)) if a.bench else []
    if a.limit: be = be[:4]
    model = AutoModelForImageTextToText.from_pretrained(a.model, dtype=torch.bfloat16, device_map=dev).eval().requires_grad_(False)
    cfg = model.config.text_config; lm = model.model.language_model; W = model.lm_head.weight
    w0 = {}
    idx = json.load(open(a.model + "/model.safetensors.index.json"))["weight_map"]
    for f in {v for k, v in idx.items() if k.startswith("mtp.")}:
        with safe_open(f"{a.model}/{f}", "pt") as s: w0.update({k[4:]: s.get_tensor(k) for k in s.keys() if k.startswith("mtp.")})
    heads = {}
    for n in ["untrained", *RECIPES]:
        heads[n] = Head(cfg).to(dev, torch.float32); heads[n].load_state_dict({k: v.float() for k, v in w0.items()}, strict=True)
    heads["untrained"].requires_grad_(False)
    log("loaded; recipes", RECIPES, "; train/val/bench", len(tr), len(va), len(be))
    seen = {}
    lm.register_forward_pre_hook(lambda m, ar, kw: seen.update(emb=kw["inputs_embeds"], pos=kw["position_ids"]), with_kwargs=True)
    start = tok.encode("<|im_start|>assistant\n<think>\n\n</think>\n\n", add_special_tokens=False)
    end_id, pad_id = tok.convert_tokens_to_ids("<|im_end|>"), tok.convert_tokens_to_ids("<|image_pad|>")
    us = tok.encode("<|im_start|>user\n", add_special_tokens=False)

    def spans(ids, last_only):
        out, n, i, live = [], len(start), 0, False
        L = ids.tolist()
        while i < len(L):
            if L[i] == us[0] and L[i:i + len(us)] == us: live = False
            elif L[i] == pad_id: live = True
            elif L[i] == start[0] and L[i:i + n] == start:
                s = i + n; e = s
                while e < len(L) and L[e] != end_id: e += 1
                if live and e < len(L): out.append((s, e))
                i = e
            i += 1
        return out[-1:] if last_only else out

    @torch.no_grad()
    def target(b):
        b = {k: v.to(dev) for k, v in b.items()}
        h = model.model(**b, use_cache=False).last_hidden_state[0]
        pos = seen["pos"]; pos = pos[-3:] if pos.shape[0] == 4 else pos
        c, s = lm.rotary_emb(h[None], pos)
        return b["input_ids"][0], h, seen["emb"][0], c[0], s[0]

    def anchors(b, last_only, cap=None):
        ids, h, emb, cos, sin = target(b); sp = spans(b["input_ids"][0], last_only)
        A = [(p, e) for s, e in sp for p in range(s - 1, e - 1)]
        if cap and len(A) > cap: A = sorted(random.sample(A, cap))
        E = torch.tensor([e for _, e in A], device=dev); A = torch.tensor([p for p, _ in A], device=dev)
        n = ids.shape[0]; e1 = torch.cat([emb[1:], emb[-1:]])
        def draft(head, K):
            with torch.autocast(dev, torch.bfloat16):
                return head(h, e1, cos, sin, A, K, lambda k: emb[(A + k).clamp(max=n - 1)], None)
        return ids, h, A, E, draft, sp

    def losses(h, A, E, outs, K, weighting):
        tot, parts = 0.0, []; reach = torch.ones(A.shape[0], device=dev)
        for k in range(1, K + 1):
            ok = A + k + 1 <= E
            if not ok.any(): parts.append((0., 0., 0)); continue
            with torch.no_grad(): T = (h[(A + k)[ok]] @ W.T.to(h.dtype)).float(); q = T.softmax(-1); lq = T.log_softmax(-1)
            S = (outs[k - 1][ok].to(W.dtype) @ W.T).float().log_softmax(-1)
            kl = (q * (lq - S)).sum(-1)
            w = reach[ok] if weighting == "reach" else 0.9 ** (k - 1)
            tot = tot + (kl * w).sum() / A.shape[0]
            with torch.no_grad():
                parts.append((kl.sum().item(), (T.argmax(-1) == S.argmax(-1)).sum().item(), int(ok.sum())))
                nr = torch.zeros_like(reach); nr[ok] = reach[ok] * torch.minimum(q, S.exp()).sum(-1); reach = nr   # chance this draft is accepted too
        return tot, parts

    @torch.no_grad()
    def evaluate(rows, name):
        K = a.steps; st = {n: [0, 0, [[0, 0] for _ in range(K)]] for n in heads}; same = nt = 0; te = time.time()
        for b, last in loader(rows, False):
            ids, h, A, E, draft, sp = anchors(b, last)
            T = torch.stack([(h[(A + k).clamp(max=h.shape[0] - 1)] @ W.T).argmax(-1) for k in range(1, K + 1)], 1)
            ok = torch.stack([A + k + 1 <= E for k in range(1, K + 1)], 1)
            for s, e in sp: same += int(((h[s - 1:e] @ W.T).argmax(-1) == ids[s:e + 1]).sum()); nt += e + 1 - s
            for n, hd in heads.items():
                r = st[n]; D = torch.stack([(o.to(W.dtype) @ W.T).argmax(-1) for o in draft(hd, K)], 1); hit = (D == T) & ok
                for k in range(K): r[2][k][0] += int(hit[:, k].sum()); r[2][k][1] += int(ok[:, k].sum())
                at = dict(zip(A.tolist(), hit.int().cumprod(1).sum(1).tolist()))
                for s, e in sp:                   # walk the reply as the server would: accept the matching drafts, plus one
                    p = s - 1
                    while p < e - 1: p += at[p] + 1; r[1] += 1
                    r[0] += e - s
        for n, r in st.items():
            log(f"eval {name:6s} {n:13s}: {r[0] / max(r[1], 1):.3f} tokens per step | agreement " + " ".join(f"{x / max(y, 1):.2f}" for x, y in r[2]))
        log(f"eval {name}: target's top token is the reply's on {same}/{nt}; {time.time() - te:.0f}s")
        return {n: r[0] / max(r[1], 1) for n, r in st.items()}

    def loader(rows, train):
        return torch.utils.data.DataLoader(Data(rows, a.data + "/img", proc), batch_size=None, shuffle=train, num_workers=14, prefetch_factor=3)

    def save(n, tag):
        os.makedirs(a.out, exist_ok=True)
        save_file({"mtp." + k: v.detach().to(torch.bfloat16).cpu().contiguous() for k, v in heads[n].state_dict().items()}, f"{a.out}/{tag}.safetensors", metadata={"format": "pt"})

    hist = [{"seq": 0, "val": evaluate(va, "val"), "bench": evaluate(be, "bench")}]; best = (hist[0]["val"]["untrained"], "untrained", 0)
    opts = {n: torch.optim.AdamW(heads[n].parameters(), lr=r[0], betas=(0.9, 0.99), weight_decay=0.0) for n, r in RECIPES.items()}
    ntok, tl = 0, time.time(); fresh = lambda: {n: [[0., 0, 0] for _ in range(a.steps)] for n in RECIPES}; run_s = fresh()
    for i, (b, last) in enumerate(loader(tr, True)):
        el = (time.time() - tl) / 60; prog = max(i / len(tr), el / a.max_minutes)
        if prog >= 1: break
        ids, h, A, E, draft, _ = anchors(b, last, a.anchors); ntok += ids.shape[0]
        for n, (lr0, acc, weighting) in RECIPES.items():
            loss, parts = losses(h, A, E, draft(heads[n], a.steps), a.steps, weighting); (loss / acc).backward()
            for r, p in zip(run_s[n], parts): r[0] += p[0]; r[1] += p[1]; r[2] += p[2]
            if (i + 1) % acc == 0:
                for g in opts[n].param_groups: g["lr"] = lr0 * min(1, (i + 1) / 160) * (0.5 * (1 + math.cos(math.pi * min(1, prog))) * 0.95 + 0.05)
                torch.nn.utils.clip_grad_norm_(heads[n].parameters(), 1.0); opts[n].step(); opts[n].zero_grad(set_to_none=True)
        if (i + 1) % 80 == 0:
            log(f"seq {i + 1}/{len(tr)} kl steps 1/4/8: " + " | ".join(f"{n} " + "/".join(f"{run_s[n][k][0] / max(run_s[n][k][2], 1):.3f}" for k in (0, 3, 7)) for n in RECIPES)
                + f" | {ntok / (time.time() - tl):.0f} tok/s, peak {torch.cuda.max_memory_allocated() / 1e9:.0f} GB"); run_s = fresh()
        if (i + 1) % 240 == 0:
            hist.append({"seq": i + 1, "val": evaluate(va, "val")})
            n = max(RECIPES, key=lambda n: hist[-1]["val"][n])
            if hist[-1]["val"][n] > best[0]: best = (hist[-1]["val"][n], n, i + 1); save(n, "best")
            log("best so far:", best)
            if i + 1 >= 480 and best[1] == "untrained" : log("no recipe beats the untrained head after 480 sequences: stopping"); break
    hist.append({"seq": "end", "val": evaluate(va, "val"), "bench": evaluate(be, "bench")})
    n = max(RECIPES, key=lambda n: hist[-1]["val"][n])
    if hist[-1]["val"][n] > best[0]: best = (hist[-1]["val"][n], n, "end"); save(n, "best")
    os.makedirs(a.out, exist_ok=True); json.dump({"best": best, "history": hist}, open(a.out + "/result.json", "w")); log("done", best)


if __name__ == "__main__":
    main()
