"""The expert step stage by stage: router sums, first and second expert products read from the kernel's own sums, against PyTorch with the same rounding,
per expert and K part / row tile; and whether repeats are bit-equal."""
import os, sys, torch
sys.path.insert(0, "/kern")
import q4k
D, B = "cuda", torch.bfloat16; torch.manual_seed(0); T = 6
R = lambda *s, k=1.: (torch.randn(*s, device=D) * k).to(B)
E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D); silu = torch.nn.functional.silu
def nvfp4(w):
    e, n, k = w.shape; x = w.float().view(e, n, k // 16, 16); am = x.abs().amax(-1); g = am.amax((1, 2)) / (6 * 448)
    sc = (am / 6 / g[:, None, None]).to(torch.float8_e4m3fn); sv = sc.float()[..., None] * g[:, None, None, None]
    c = ((x.abs() / sv)[..., None] - E2).abs().argmin(-1); val = E2[c] * x.sign() * sv; c = (c | ((x < 0).long() << 3)).to(torch.uint8).view(e, n, k)
    return c[..., 0::2] | (c[..., 1::2] << 4), sc.view(torch.uint8), g, val.view(e, n, k)
def fq4(x, gs):
    p = x.float().view(*x.shape[:-1], -1, 16) * gs; sc = (p.abs().amax(-1, keepdim=True) / 6).clamp(max=448).to(torch.float8_e4m3fn).float()
    q = E2[((p.abs() / sc.clamp_min(1e-9))[..., None] - E2).abs().argmin(-1)] * p.sign() * sc; return (q / gs).view(x.shape)
up = [nvfp4(torch.randn(64, 1024, 2048, device=D) * .05) for _ in range(4)]; dn = [nvfp4(torch.randn(64, 2048, 512, device=D) * .05) for _ in range(4)]
cat = lambda l, i: torch.cat([x[i] for x in l]); v1, v2 = cat(up, 3).half(), cat(dn, 3).half()
hc = lambda: q4k.HC(R(8192, k=.1), R(260, 8192, k=.02), R(8192, 256, k=.1))
gate, sg, s1, s2 = R(256, 2048, k=.05), R(2048, k=.02), R(1024, 2048, k=.03), R(2048, 512, k=.03)
l = q4k.Layer([hc(), hc()])
GS1, GS2 = 448 * 6 / 8., 448 * 6 / 600.
l.set_moe(gate, sg, s1, s2, q4k.pack_nv(cat(up, 0), cat(up, 1)), q4k.pack_nv(cat(dn, 0), cat(dn, 1)), cat(up, 2), cat(dn, 2), GS1, GS2)
last = q4k.Layer([hc(), None]); ops = q4k.build_ops([("M", 0), ("E0", 1)]); m = q4k.Launch(ops, [l, last], [None, None], D)
oplist = ops[0] if isinstance(ops, tuple) else ops; at = {o.type: o.acc for o in oplist[:8]}; nacc = m.args.nacc
val = lambda w: (w >> 8).double() / 2 ** 28
rel = lambda a, b: ((a - b).norm() / b.norm().clamp_min(1e-30)).item()
for name, mix in (("independent tokens", 0.), ("similar tokens", 2.), ("independent tokens, no shared expert", 0.)):
    if "no shared" in name: l.moe["sh2_s"].zero_(); s2 = s2 * 0
    base = torch.randn(1, 8192, device=D); h = ((torch.randn(T, 8192, device=D) + mix * base) / (1 + mix * mix) ** .5).to(B); o, inj = R(T, 2048), R(T, 4); first = None
    for rep in range(int(os.environ.get("REPS", "4"))):
        n = m.count[0].item() // 144; m(h, o, inj=inj); torch.cuda.synchronize(); A = m.acc[(n & 1) * nacc:][:nacc].clone()
        y = (m.words[0][:T * 2048].view(T, 2048) & ~255).view(torch.float32)
        rt = A[at[q4k.RTR]:][:T * 2048].view(T, 2048)[:, :256]; top = (y.double() @ gate.double().T).topk(8, -1)
        r = m.words[4][:T * 16].view(torch.int64).view(T, 8); ids, w = (r & 255), ((r & 0xffffff00).int()).view(torch.int32)[..., ].contiguous()
        w = torch.tensor([[x & 0xffffff00 for x in q] for q in r.tolist()], dtype=torch.int64, device=D).to(torch.int32).view(torch.float32)
        E1 = A[at[q4k.EX1]:][:T * 8 * 1024].view(T, 8, 1024); E2s = A[at[q4k.EX2]:][:T * 2048].view(T, 2048)
        g = torch.stack([torch.stack([v1[ids[t, k]].float() @ fq4(y[t], GS1) for k in range(8)]) for t in range(T)]).double(); kg = val(E1)
        x = silu(kg[..., :512]) * kg[..., 512:]; sh = torch.sigmoid(y.double() @ sg.double()); q = y.double() @ s1.double().T; q = (silu(q[:, :512]) * q[:, 512:]) @ s2.double().T * sh[:, None]
        e2 = torch.stack([sum(w[t, k].double() * (v2[ids[t, k]].float() @ fq4(x[t, k], GS2)).double() for k in range(8)) for t in range(T)])
        if rep == 0: first = A; print(f"== {name}: distinct experts {len(set(ids.flatten().tolist()))}")
        d = [(k, rel(val(E1)[t, k], g[t, k])) for t in range(T) for k in range(8)]; bad = [(i // 8, i % 8, int(ids[i // 8, i % 8]), round(x_[1], 2)) for i, x_ in enumerate(d) if x_[1] > .03]
        print(f"rep {rep}: router {rel(val(rt), y.double() @ gate.double().T):.1e}, true top-8 found {sum(len(set(a) & set(b)) for a, b in zip(ids.tolist(), top.indices.tolist())) / (8 * T):.3f} duplicates {sum(8 - len(set(a)) for a in ids.tolist())} weights {rel(w.double().sort(-1).values, torch.softmax(top.values, -1).sort(-1).values):.1e} | product 1 {rel(kg, g):.1e}, wrong "
              f"(token, route, expert, error) {len(bad)} of {T * 8}: {bad[:10]} | product 2 + shared {rel(val(E2s), e2 + q):.1e} | bit-equal to rep 0: router {torch.equal(rt, first[at[q4k.RTR]:][:T * 2048].view(T, 2048)[:, :256])} "
              f"product 1 {torch.equal(E1, first[at[q4k.EX1]:][:T * 8 * 1024].view(T, 8, 1024))} product 2 {torch.equal(E2s, first[at[q4k.EX2]:][:T * 2048].view(T, 2048))}", flush=True)
        F2 = first[at[q4k.EX2]:][:T * 2048].view(T, 2048); df = (E2s != F2); dv = (val(E2s) - val(F2)).abs()
        if rep == 0: ids0, w0 = ids.clone(), w.clone()
        if rep and df.any(): print(f"   words that differ from rep 0: {int(df.sum())} of {df.numel()}, by token {df.sum(1).tolist()}, by row tile {df.view(T, 16, 128).sum((0, 2)).tolist()}, largest difference {dv.max().item():.1e} "
                                   f"(values' rms {val(F2).square().mean().sqrt().item():.1e}), part counts {sorted(set((E2s & 255).flatten().tolist()))}, ids equal {torch.equal(ids, ids0)} weights equal {torch.equal(w, w0)}", flush=True)
        RA, RF = A[at[q4k.RTR]:][:T * 2048].view(T, 2048), first[at[q4k.RTR]:][:T * 2048].view(T, 2048)
        if rep: print("   first sums of the shared expert: " + ", ".join(f"{n} {'equal' if torch.equal(RA[:, a:b], RF[:, a:b]) else 'differ by ' + format((val(RA[:, a:b]) - val(RF[:, a:b])).abs().max().item(), '.1e')}" for n, a, b in (("gate rows", 256, 768), ("up rows", 768, 1280), ("its gate", 1280, 1281))), flush=True)
        if rep == 0 and bad:
            t, k = bad[0][:2]; print("   product 1 error by row tile of 128:", [round(rel(kg[t, k, a:a + 128], g[t, k, a:a + 128]), 2) for a in range(0, 1024, 128)], flush=True)
        z = (val(E2s) - e2 - q); print("   product 2 error by row tile of 128:", [round(rel(val(E2s)[:, a:a + 128], (e2 + q)[:, a:a + 128]), 2) for a in range(0, 2048, 128)], flush=True) if rep == 0 else None
