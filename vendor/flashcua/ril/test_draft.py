from pathlib import Path
import sys, torch
sys.path.insert(0, str(Path(__file__).resolve().parent)); torch.set_num_threads(4); torch.manual_seed(0)
import train_dflash2 as T
T.WIN = 12
c = dict(hidden_size=64, intermediate_size=96, num_attention_heads=4, num_key_value_heads=2, head_dim=16, num_hidden_layers=2, vocab_size=50, dflash_config=dict(selector_rank=8, target_layer_ids=[0, 1]))
m = T.Draft(c); [torch.nn.init.normal_(p, std=.3) for p in m.parameters()]; m.train()
aux = torch.randn(40, 128); A = torch.tensor([3, 20, 33]); e = torch.randn(3, 64); mk = torch.randn(64)
o = m(aux, A, e, mk); o.sum().backward(); print("shapes", tuple(o.shape), "grads", sum(p.grad is not None for p in m.parameters()), "/", len(list(m.parameters())))
m.eval()
with torch.no_grad():
    o = m(aux, A, e, mk); alone = torch.cat([m(aux, A[i:i+1], e[i:i+1], mk) for i in range(3)]); print("batch vs alone", float((o - alone).abs().max()))
    x2 = aux.clone(); x2[21:] += 5; x2[:20 - 12 + 1] += 5; print("leak for the middle anchor", float((m(x2, A[1:2], e[1:2], mk) - o[1:2]).abs().max()), "| changes inside the window matter:", float((m(aux + 1, A[1:2], e[1:2], mk) - o[1:2]).abs().max()) > 0)
    cv = T.Conv(64); [torch.nn.init.normal_(p) for p in cv.parameters()]; x = torch.randn(2, 8, 64); y, co = cv.prepare(x); d = cv.kernel_projection(x).view(2, 8, 2, 2, 4); ref = torch.zeros_like(x)
    for n in range(2):
        for t in range(8):
            for ch in range(64): ref[n, t, ch] = sum((cv.base_kernel[0, k, ch] + d[n, t, 0, k, ch // 16]) * x[n, t - k, ch] for k in range(2) if t >= k)
    print("conv vs loop", float((y - ref).abs().max()))
