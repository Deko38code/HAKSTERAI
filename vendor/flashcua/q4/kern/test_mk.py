"""The megakernel's linear-attention path against a plain PyTorch implementation, and its time per layer."""
import os, sys, torch
sys.path.insert(0, "/kern")
import q4k
D, B = "cuda", torch.bfloat16; torch.manual_seed(0)
print(torch.cuda.get_device_name(), "SMs", torch.cuda.get_device_properties(0).multi_processor_count, "smem of a CTA", q4k.lib().smem, flush=True)
NL, SPEC = int(os.environ.get("NL", "2")), 5; T = SPEC + 1
R = lambda *s, k=1.: (torch.randn(*s, device=D) * k).to(B)


E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D)


def nvfp4(w):
    """[E, n, K] -> codes [E, n, K / 2], scales [E, n, K / 16], global scale [E], and the values they stand for"""
    e, n, k = w.shape; x = w.float().view(e, n, k // 16, 16); am = x.abs().amax(-1); g = am.amax((1, 2)) / (6 * 448)
    sc = (am / 6 / g[:, None, None]).to(torch.float8_e4m3fn); sv = sc.float()[..., None] * g[:, None, None, None]
    c = ((x.abs() / sv)[..., None] - E2).abs().argmin(-1); val = E2[c] * x.sign() * sv; c = (c | ((x < 0).long() << 3)).to(torch.uint8).view(e, n, k)
    return c[..., 0::2] | (c[..., 1::2] << 4), sc.view(torch.uint8), g, val.view(e, n, k)


def moe_weights():
    up = [nvfp4(torch.randn(64, 1024, 2048, device=D) * .05) for _ in range(4)]; dn = [nvfp4(torch.randn(64, 2048, 512, device=D) * .05) for _ in range(4)]
    cat = lambda l, i: torch.cat([x[i] for x in l])
    return dict(gate=R(256, 2048, k=.05), sgate=R(2048, k=.02), sh1=R(1024, 2048, k=.03), sh2=R(2048, 512, k=.03), ex1=(cat(up, 0), cat(up, 1)), ex2=(cat(dn, 0), cat(dn, 1)), g1=cat(up, 2), g2=cat(dn, 2),
                v1=cat(up, 3).to(torch.float16), v2=cat(dn, 3).to(torch.float16))


def weights():
    hc = lambda: (R(8192, k=.1), R(260, 8192, k=.02), R(8192, 256, k=.1))
    return dict(hc=[hc(), hc()], qkvz=R(12288, 2048, k=.03), ba=R(64, 2048, k=.02), out=R(2048, 4096, k=.05), conv=R(8192, 4, k=.5), gn=R(128, k=.1) + 1, alog=R(32, k=.5), dt=R(32, k=.5))


W = [weights() for _ in range(NL)]
lay = [q4k.Layer([q4k.HC(*h) for h in w["hc"]], w["qkvz"], w["ba"], w["out"], w["conv"], w["gn"], w["alog"], w["dt"]) for w in W]
MOE = os.environ.get("MOE", "1") == "1"
if MOE:
    MW = [moe_weights() for _ in W]
    for l, w in zip(lay, MW): l.set_moe(w["gate"], w["sgate"], w["sh1"], w["sh2"], q4k.pack_nv(*w["ex1"]), q4k.pack_nv(*w["ex2"]), w["g1"], w["g2"], 448 * 6 / 8., 448 * 6 / 600.)
NSLOT = 16
S = [torch.randn(NSLOT, 32, 128, 128, device=D) * .1 for _ in W]; CS = [R(NSLOT, 8192, 3 + SPEC) for _ in W]
slots = [torch.tensor([3 + (i + l) % 6 for i in range(T)], dtype=torch.int32, device=D) for l in range(NL)]
bf = lambda x: x.to(B).double(); silu = lambda x: x * torch.sigmoid(x)


def ref(h, out, inj, acc, S, CS):
    h, out, inj = h.double(), out.double(), inj.double(); S, CS = [s.clone().double() for s in S], [c.clone() for c in CS]; n = h.shape[0]

    def boundary(w, h, out, inj):
        h = bf(h.view(n, 4, 2048) + (2 * torch.sigmoid(inj / 4))[:, :, None] * out[:, None]); x = h * torch.rsqrt(h.square().mean(-1, keepdim=True) + 1e-6)
        x = x * (1 + w[0].double().view(4, 2048)); d = x.view(n, 8192) @ w[1].double().T
        low = bf(silu(d[:, :256] / 4)); y = bf((torch.sigmoid(low @ w[2].double().T).view(n, 4, 2048) * x).mean(1)); return h.view(n, 8192), y, bf(d[:, 256:260])
    for l, w in enumerate(W):
        h, y, inj = boundary(w["hc"][0], h, out, inj)
        qz, ba = bf(y @ w["qkvz"].double().T), bf(y @ w["ba"].double().T); sl = slots[l].tolist()
        raw = torch.cat([CS[l][sl[0]][:, acc - 1:acc + 2].double(), qz[:, :8192].T], 1)                       # [8192, 3 + n]
        x = bf(silu(sum(raw[:, p:p + n] * w["conv"][:, p:p + 1].double() for p in range(4)))).T                # [n, 8192]
        q, k, v = x[:, :2048].view(n, 16, 128), x[:, 2048:4096].view(n, 16, 128), x[:, 4096:].view(n, 32, 128)
        q = (q * torch.rsqrt(q.square().sum(-1, keepdim=True) + 1e-6) * 128 ** -.5).repeat_interleave(2, 1); k = (k * torch.rsqrt(k.square().sum(-1, keepdim=True) + 1e-6)).repeat_interleave(2, 1)
        dec = torch.exp(-torch.exp(w["alog"].double()) * torch.nn.functional.softplus(ba[:, 32:] + w["dt"].double())); beta = torch.sigmoid(ba[:, :32])
        s = S[l][sl[acc - 1]].clone(); o = []
        for t in range(n):
            s = s * dec[t][:, None, None]; s = s + ((v[t] - (s @ k[t][:, :, None])[..., 0]) * beta[t][:, None])[:, :, None] * k[t][:, None]
            o.append((s @ q[t][:, :, None])[..., 0]); S[l][sl[t]] = s
        o = bf(torch.stack(o)); o = o * torch.rsqrt(o.square().mean(-1, keepdim=True) + 1e-6) * w["gn"].double() * torch.sigmoid(qz[:, 8192:].view(n, 32, 128))
        out = bf(bf(o).view(n, 4096) @ w["out"].double().T)
        CS[l][sl[0]] = raw[:, 1:].to(B)
        if MOE:
            h, y, inj = boundary(w["hc"][1], h, out, inj); m = MW[l]; lg = y @ m["gate"].double().T; top = lg.topk(8, -1); rw = torch.softmax(top.values, -1); out = torch.zeros_like(y)
            for t in range(n):
                for k in range(8):
                    e = top.indices[t, k]; g = m["v1"][e].double() @ y[t]; out[t] += rw[t, k] * (m["v2"][e].double() @ (silu(g[:512]) * g[512:]))
            g = y @ m["sh1"].double().T; out = bf(out + torch.sigmoid(y @ m["sgate"].double())[:, None] * ((silu(g[:, :512]) * g[:, 512:]) @ m["sh2"].double().T)); uniq.append(len(set(top.indices.flatten().tolist())))
    h, y, inj = boundary(W[-1]["hc"][1], h, out, inj); return h, y, inj, S, CS


uniq = []; MIX = float(os.environ.get('MIX', '0'))
err = lambda a, b: ((a.double() - b.double()).norm() / b.double().norm()).item()
S1, C1 = [s.clone() for s in S], [c.clone() for c in CS]
BL = [b for l in range(NL) for b in (("A", l), ("M", l))[: 2 if MOE else 1]] + [("E1", NL - 1)]
if os.environ.get("PROD"): BL = BL[1:]  # as served after a sparse-attention layer: the launch starts with the experts
m = q4k.Launch(q4k.build_ops(BL), lay, list(zip(S1, C1, slots)), D)
bad = 0
for rep in range(0 if os.environ.get("PROD") else int(os.environ.get("REPS", "20"))):
    h, out, inj = R(T, 8192, k=2.), R(T, 2048), R(T, 4); acc = 1 + rep % T
    if MIX: h, out, inj = [((x.float() + MIX * torch.randn(1, x.shape[1], device=D) * x.float().std()) / (1 + MIX * MIX) ** .5).to(B) for x in (h, out, inj)]  # tokens as alike as real ones
    for a, b in zip(S1 + C1, S + CS): a.copy_(b)
    n = m(h, out, inj=inj, accepted=torch.tensor([acc], dtype=torch.int32, device=D)); torch.cuda.synchronize(); r = ref(h, out, inj, acc, S, CS)
    e = [err(a, b) for a, b in zip(n, r[:3])] + [max(err(a, b) for a, b in zip(S1, r[3])), max(err(a, b) for a, b in zip(C1, r[4]))]
    ok = max(e) < .1 and all(x == x for x in e); bad += not ok
    if rep < 3 or not ok and bad < 4: print(f"rep {rep} accepted {acc}: state {e[0]:.1e} output {e[1]:.1e} injection {e[2]:.1e} recurrent {e[3]:.1e} convolution {e[4]:.1e}", flush=True)
# the same launch again and again, on the same input and states: every sum is an integer add, so anything but equal bits is a race
h, out, inj = R(T, 8192, k=2.), R(T, 2048), R(T, 4)
if MIX: h, out, inj = [((x.float() + MIX * torch.randn(1, x.shape[1], device=D) * x.float().std()) / (1 + MIX * MIX) ** .5).to(B) for x in (h, out, inj)]
first, uneq = None, 0; names = ["state", "output", "injection"] + [f"recurrent {l}" for l in range(NL)] + [f"convolution {l}" for l in range(NL)]; worst = {}
for rep in range(int(os.environ.get("EQ", "40"))):
    for a, b in zip(S1 + C1, S + CS): a.copy_(b)
    if rep % 2: torch.cuda.synchronize()
    n = [x.clone() for x in m(h, out, inj=inj, accepted=torch.tensor([3], dtype=torch.int32, device=D))] + [x.clone() for x in S1 + C1]
    if first is None: first = n
    d = {k: err(a, b) for k, a, b in zip(names, n, first) if not torch.equal(a, b)}; uneq += bool(d)
    for k, v in d.items(): worst[k] = max(worst.get(k, 0), v)
print("repeats that differ:", uneq, {k: f"{v:.1e}" for k, v in worst.items()}, flush=True)
print("bad runs", bad, "distinct experts per layer", sum(uniq) / max(1, len(uniq)), flush=True)
acc = torch.tensor([2], dtype=torch.int32, device=D); rows = []
for k in range(int(os.environ.get("INPUTS", "6"))):
    h, out, inj = R(T, 8192, k=2.), R(T, 2048), R(T, 4); best = 1e9; c0 = m.count.tolist()
    if MIX: h, out, inj = [((x.float() + MIX * torch.randn(1, x.shape[1], device=D) * x.float().std()) / (1 + MIX * MIX) ** .5).to(B) for x in (h, out, inj)]
    for _ in range(4):
        torch.cuda.synchronize(); g = torch.ones(8192, 8192, device=D); g = g @ g; a, b = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True); a.record()
        for _ in range(50): m(h, out, inj=inj, accepted=acc)
        b.record(); b.synchronize(); best = min(best, a.elapsed_time(b) / 50 * 1e3)
    c1 = m.count.tolist(); rows.append((best, (c1[2] - c0[2]) / max(1, c1[3] - c0[3])))
print("per input: " + ", ".join(f"{t:.1f} us ({e:.0f} experts)" for t, e in rows)); best = sum(t for t, _ in rows) / len(rows); c0 = [0] * 4
c1 = m.count.tolist(); print(f"timed with {(c1[2] - c0[2]) / max(1, c1[3] - c0[3]):.1f} distinct experts per layer")
print(f"{NL} layers + 1 boundary, {T} tokens, experts {MOE}: {best:.1f} us per launch, {best / NL:.1f} us per layer")

if os.environ.get("PROF"):
    L = []
    for _ in range(8):
        for _ in range(4): m(h, out, inj=inj, accepted=acc)
        torch.cuda.synchronize(); L.append(m.prof.view(144, 64, 8).float().clone() / 1920)
    P = torch.stack(L).median(0).values
    ON = {0: range(128), 1: range(80, 144), 2: range(144), 3: range(128), 4: range(128), 5: range(48), 6: range(48, 64), 7: range(64, 65), 8: range(144), 9: range(144), 10: range(144)}
    print("op           | inputs complete: first / median / last CTA | B ready: med / last | tensor core done: med / last | published: med / last   (us)")
    for i in range(m.args.nops):
        ty = m.args.ops[i].type; q = P[list(ON[ty]), i]; g = lambda k: f"{q[:, k].median():6.1f} {q[:, k].max():6.1f}"
        x = f"   state ready {q[:, 6].median():.1f}, recurrence done {q[:, 7].median():.1f}, convolution done {q[:, 5].median():.1f}" if ty == 3 else ""
        print(f"{i:2d} {q4k.NAMES[ty]:9s} | {q[:, 1].min():6.1f} {g(1)} | {g(2)} | " + (f"{g(3)} | {g(4)}" if ty not in (3, 7, 10) else x))
    q = P[:, 63]
    if MOE: print("first expert step's stream (us): " + ", ".join(f"{n} load {q[:, k].median():.1f} (last CTA {q[:, k].max():.1f})" for k, n in ((0, "first"), (2, "last"))))
    if os.environ.get("DETAIL"):
        for i in [int(x) for x in os.environ["DETAIL"].split(",")]:
            ty = m.args.ops[i].type; on = torch.tensor(list(ON[ty]), device=D); q = P[on, i]; print(f"op {i} {q4k.NAMES[ty]}")
            for k, n in ((1, "inputs"), (2, "B ready"), (5, "first run issued"), (7, "first run done"), (6, "last run issued"), (3, "last run done"), (4, "published")):
                s, o = q[:, k].sort(); z = len(s); print(f"   {n:18s} " + " ".join(f"p{p} {s[min(z - 1, z * p // 100)]:.1f}" for p in (0, 10, 25, 50, 75, 90, 100)) + "   last CTAs " + " ".join(str(on[j].item()) for j in o[-10:]))

    if os.environ.get("TAIL"):
        for i in [int(x) for x in os.environ["TAIL"].split(",")]:
            q = P[:, i]; o = q[:, 4].argsort(descending=True); print(f"op {i}: the last CTAs to publish (inputs, B, first issued, first done, last issued, last done, published)")
            for c in o[:14].tolist() + o[70:74].tolist(): print(f"   CTA {c:3d}: " + " ".join(f"{q[c, k]:6.1f}" for k in (1, 2, 5, 7, 6, 3, 4)))

    for i in range(m.args.nops):
        if m.args.ops[i].type == 7: print(f"op {i} top 8 on CTA 64: inputs token 0 {P[64, i, 1]:.1f}, last token {P[64, i, 0]:.1f}; routes published, tokens 1..: " + " ".join(f"{P[64, i, 2 + t]:.1f}" for t in range(1, T)) + f" | next op starts {P[64, i + 1, 1]:.1f}, others' median {P[:, i + 1, 1].median():.1f}, ready {P[:, i + 1, 2].median():.1f}")

    q = torch.cat([P[:, 60], P[:, 61], P[:, [i for i in range(m.args.nops) if m.args.ops[i].type == 8][-1]][:, [2]]], 1)
    print("last expert step's start, by CTA: warps 0-7 arrive | all there, warps 0 / 1 see a route, 1 has all, all there | done")
    for c in list(range(0, 144, 12)) + [1, 2, 64, 65]: print(f"   CTA {c:3d}: " + " ".join(f"{x:.1f}" for x in q[c, :8].tolist()) + " | " + " ".join(f"{x:.1f}" for x in q[c, 8:13].tolist()) + f" | {q[c, 16]:.1f}")
