"""Fine-tuning for early words: the transducer loss over the alignments that write every token between the start of its word and the head's deadline (window.py)."""
import argparse, glob, json, math, os, queue, random, threading, time
import numpy as np, torch, torch.nn.functional as F
from feat import Mel
from net import Net, BL, LEADS, load
import window
ap = argparse.ArgumentParser(); ap.add_argument("--hours", type=float, default=1900, help="hours of audio to train on"); ap.add_argument("--batch", type=float, default=1500, help="seconds of audio in a batch"); ap.add_argument("--lr", type=float, default=6e-5)
ap.add_argument("--lr2", type=float, default=2e-4); ap.add_argument("--name", default="a"); ap.add_argument("--init", default=""); ap.add_argument("--noise", type=float, default=.35); ap.add_argument("--wrong", type=float, default=.03); ap.add_argument("--warm", type=int, default=200); ap.add_argument("--weights", default=".4,1,1,.6", help="of the heads"); ap.add_argument("--ema", type=float, default=.998); ap.add_argument("--mix", default="ls:1", help="shares of the hours: ls, ps, vp, ami"); ap.add_argument("--limit", type=int, default=0); a = ap.parse_args()
D = "cuda"; torch.backends.cuda.matmul.allow_tf32 = True; torch.manual_seed(0); random.seed(0);
KIND = lambda f: "ls" if "/v/ls/" in f else "".join(c for c in os.path.basename(f)[:-4] if not c.isdigit()); HOURS = dict(ls=7.45, ps=7.3, vp=18.2, ami=1.5); MIX = {x.split(":")[0]: float(x.split(":")[1]) for x in a.mix.split(",")}; files = sorted(f for f in glob.glob("/v/ls/targets/*.npz") + glob.glob("/v/mix/targets/*.npz") if KIND(f) in MIX); q = queue.Queue(48); stop = threading.Event()


def loader(k, n):
    rng = random.Random(k)
    while not stop.is_set():
        by = {k: rng.sample(v, len(v)) for k, v in ((k, [f for f in files if KIND(f) == k]) for k in MIX)}; fs = []
        while all(by.values()) and len(fs) < 60: k = rng.choices(list(MIX), [MIX[k] / HOURS[k] for k in MIX])[0]; fs.append(by[k].pop())
        for g in range(0, len(fs), 3):  # a few shards at a time, mixed
            S = []
            for f in fs[g: g + 3]: t = np.load(f); j = f.replace("/v/ls/targets/", "/v/ls/train/").replace("/v/mix/targets/", "/v/mix/").replace(".npz", ""); S.append((json.load(open(j + ".json")), np.load(j + ".npy"), {k: t[k] for k in t.files}))
            U = [(s, i) for s, x in enumerate(S) for i in range(len(x[0])) if x[2]["off"][i + 1] > x[2]["off"][i]]; rng.shuffle(U)
            for c in range(0, len(U), 4096):
                part = sorted(U[c: c + 4096], key=lambda u: S[u[0]][0][u[1]]["n"]); bs, cur = [], []
                for u in part:
                    cur.append(u); L = S[u[0]][0][u[1]]["n"] / 16000 + 1
                    if len(cur) * L > a.batch: bs.append(cur[:-1]); cur = [u]
                rng.shuffle(bs)
                for b in bs:
                    rec = []
                    for s, i in b: me, au, t = S[s]; o, e = t["off"][i], t["off"][i + 1]; rec.append((au[me[i]["at"]: me[i]["at"] + me[i]["n"]], t["tok"][o:e], t["start"][o:e], t["end"][o:e], t["punct"][o:e]))
                    P = [rng.randrange(1280) for _ in rec]; L = max(len(r[0]) + p for r, p in zip(rec, P)) + 8000; L = -(-L // 12800) * 12800; Um = max(len(r[1]) for r in rec); Um = -(-Um // 8) * 8; B = len(rec)
                    W = np.zeros((B, L), np.int16); K = np.zeros((B, Um), np.int64); TS = np.full((B, Um), 1e6, np.float32); TE = TS.copy(); PU = np.zeros((B, Um), bool)
                    for r, ((w, tk, ts, te, pu), p) in enumerate(zip(rec, P)): W[r, p: p + len(w)] = w; K[r, : len(tk)] = tk; TS[r, : len(tk)] = ts + p / 16000; TE[r, : len(tk)] = te + p / 16000; PU[r, : len(tk)] = pu
                    n = np.array([len(r[0]) + p for r, p in zip(rec, P)]); u = np.array([len(r[1]) for r in rec]); x = [torch.from_numpy(v).pin_memory() for v in (W, K, TS, TE, PU, n, u)]; q.put(x)
                    if stop.is_set(): return


net = (load(a.init) if a.init else Net().to(D)).train(); mel = Mel(); WH = torch.tensor([float(x) for x in a.weights.split(",")], device=D); WH = WH / WH.sum(); ema = {k: v.detach().clone() for k, v in net.state_dict().items()}
save = lambda: (os.makedirs("/v/ft", exist_ok=True), torch.save({k: v.half() for k, v in ema.items()}, f"/v/ft/{a.name}.pt"))  # the weights averaged over the last steps
enc = [p for n, p in net.named_parameters() if ".encoder." in n]; oth = [p for n, p in net.named_parameters() if ".encoder." not in n]; opt = torch.optim.AdamW([dict(params=enc, lr=a.lr, base=a.lr), dict(params=oth, lr=a.lr2, base=a.lr2)], betas=(.9, .98), weight_decay=1e-3, fused=True)
[threading.Thread(target=loader, args=(k, 4), daemon=True).start() for k in range(5)]; seen = 0.0; step = 0; t0 = time.time(); acc = []


def features(W, n):
    """Audio with random gain and other speakers or hiss mixed in -> log-mel."""
    x = W.float() / 32768; B, L = x.shape; rms = (x.square().sum(1) / n).sqrt().clamp_min(1e-4)[:, None]; x = x * torch.exp(torch.empty(B, 1, device=D).uniform_(-1.2, .6)); lev = lambda lo, hi: 10 ** (-torch.empty(B, 1, device=D).uniform_(lo, hi) / 20)
    on = (torch.rand(B, 1, device=D) < a.noise).float(); x = x + on * rms * lev(8, 35) * torch.randn_like(x); on = (torch.rand(B, 1, device=D) < a.noise / 2).float(); x = x + on * lev(10, 30) * x.roll(1, 0).roll(int(torch.randint(L, ())), 1)
    x = torch.cat([x[:, :1], x[:, 1:] - 0.97 * x[:, :-1]], 1); return torch.cat([mel.frames(z.unfold(1, 400, 160)) for z in F.pad(x, (200, 200)).split(64)])


def loss_of(W, K, TS, TE, PU, n, u):
    with torch.no_grad():
        f = features(W, n); T8 = (f.shape[1] - 1) // 8 + 1; f = f[:, : 8 * (T8 - 1) + 1]; B, Um = K.shape; valid = ((n + 8000) // 1280).clamp_max(T8)
        fm = torch.rand(B, 1, 1, device=D) * 128; fw = torch.rand(B, 1, 1, device=D) * 20 * (torch.rand(B, 1, 1, device=D) < .3); mi = torch.arange(128, device=D)[None, None]; f = f.masked_fill((mi >= fm) & (mi < fm + fw), -8.0)
    with torch.autocast("cuda", torch.bfloat16): h = net.encode(f, torch.ones(f.shape[:2], dtype=torch.bool, device=D))
    T = h.shape[1]; bad = torch.rand(K.shape, device=D) < a.wrong * 2 * torch.rand(B, 1, device=D); g = net.predict(torch.where(bad, torch.randint(0, 1024, K.shape, device=D), K))
    with torch.no_grad():
        ix = lambda x: torch.ceil((x - .0125) / .08 - 1e-3); nl = len(net.leads); isl = torch.arange(Um, device=D)[None] == u[:, None] - 1; pad = torch.arange(Um, device=D)[None] >= u[:, None]; F1, L1 = [], []
        for lo_, hi_ in net.leads:
            due = torch.maximum(TS + torch.minimum(.5 * (TE - TS), torch.tensor(.05, device=D)), TE + hi_); nxt = torch.cat([due[:, 1:], due[:, -1:]], 1); due = torch.where(PU, torch.where(isl, TE + .4, nxt), due); last = ix(due); first = torch.minimum(ix(torch.where(PU, TE, torch.maximum(TS + .02, TE + lo_))), last)
            F1.append(first); L1.append(last)
        cl = lambda x: torch.minimum(torch.cat(x).clamp_min(0), (valid - 1).repeat(nl)[:, None].float()).masked_fill(pad.repeat(nl, 1), 1e5).cummax(1).values.long(); first, last = cl(F1), cl(L1); uu, vv = u.repeat(nl), valid.repeat(nl); pts, lo = window.points(first, last, uu, vv, T); r, t, k = pts.nonzero(as_tuple=True)
    e = torch.stack([hd(h.float()) for hd in net.heads]).flatten(0, 1); lp = net.joint(e[r, t], g[r % B, k]).float().log_softmax(-1); nt = torch.nn.functional.pad(K, (0, 1))[r % B, k]
    z = torch.full((nl * B, T, Um + 1), window.NO, device=D); bl = z.index_put((r, t, k), lp[:, BL]); em = z.index_put((r, t, k), lp.gather(1, nt[:, None])[:, 0]); ls = window.loss(bl, em, first, last, lo, uu, vv).view(nl, B); out = {l: (x.sum() / u.sum()).detach() for l, x in zip(net.leads, ls)}
    return (ls * WH[:, None]).sum() / u.sum(), out, len(r)


total = a.hours * 3600 / a.batch / .93; print(f"{len(files)} shards, {MIX}, about {total:.0f} steps, {sum(p.numel() for p in net.parameters()) / 1e6:.0f} M parameters, {torch.cuda.get_device_name()}", flush=True); prog = 0.0
while prog < 1 and not (a.limit and step >= a.limit):
    W, K, TS, TE, PU, n, u = [x.to(D, non_blocking=True) for x in q.get()]; prog = seen / a.hours; s = min(1, (step + 1) / a.warm) * (.5 * (1 + math.cos(math.pi * min(1, prog))) * .98 + .02)
    for gr in opt.param_groups: gr["lr"] = gr["base"] * s
    L, o, np_ = loss_of(W, K, TS, TE, PU, n, u); L.backward(); gn = torch.nn.utils.clip_grad_norm_(net.parameters(), 1.0); opt.step(); opt.zero_grad(set_to_none=True); step += 1; torch._foreach_lerp_(list(ema.values()), [v.detach() for v in net.state_dict().values()], 1 - min(a.ema, (1 + step) / (10 + step))); seen += float(n.sum()) / 16000 / 3600
    if step % 50 == 0 or step < 4: print(f"step {step} {seen:.0f} h {time.time() - t0:.0f} s, waiting batches {q.qsize()}, loss {L.item():.3f} grad {gn:.2f} mem {torch.cuda.max_memory_allocated() / 1e9:.0f} GB, {np_ / 1e3:.0f}K states | per token: " + "  ".join(f"{k[1] * 1000:.0f} ms {v.item():.3f}" for k, v in o.items()), flush=True)
    if step % 1000 == 0: save()
stop.set(); save(); print(f"saved /v/ft/{a.name}.pt after {step} steps, {seen:.0f} h of audio, {time.time() - t0:.0f} s"); os._exit(0)
