"""Transducer loss over all alignments that write token i of an utterance on a frame in [first[i], last[i]]."""
import torch
NO = -1e4


def points(first, last, u, valid, T):
    """first, last [B, U] (sorted), u [B] tokens, valid [B] frames -> mask [B, T, U + 1] of the states (frame, tokens written) a path can be in"""
    B, U = first.shape; t = torch.arange(T, device=first.device)[None, :, None]; on = torch.arange(U, device=first.device)[None, None] < u[:, None, None]
    lo = ((last[:, None] <= t) & on).sum(-1); hi = ((first[:, None] <= t) & on).sum(-1); lo0 = torch.cat([torch.zeros_like(lo[:, :1]), lo[:, :-1]], 1); k = torch.arange(U + 1, device=first.device)[None, None]
    return (k >= lo0[..., None]) & (k <= hi[..., None]) & (t < valid[:, None, None]), lo


def loss(blank, emit, first, last, lo, u, valid):
    """blank, emit [B, T, U + 1]: log probabilities of blank and of the next token (anything outside the mask is ignored) -> -log p [B]"""
    B, T, U1 = blank.shape; dev = blank.device; t = torch.arange(T, device=dev)[None, :, None]; k = torch.arange(U1, device=dev)[None, None]; f1 = torch.nn.functional.pad(first, (0, 1), value=10 ** 6); l1 = torch.nn.functional.pad(last, (0, 1), value=-1)
    live = t < valid[:, None, None]; blank = torch.where((k >= lo[..., None]) & live, blank, NO); emit = torch.where((t >= f1[:, None]) & (t <= l1[:, None]) & (k < u[:, None, None]) & live, emit, NO)
    D = T + U1; d = torch.arange(D, device=dev)[:, None] - torch.arange(U1, device=dev)[None]; ok = (d >= 0) & (d < T); ix = d.clamp(0, T - 1)[None].expand(B, -1, -1); bk = torch.where(ok, blank.gather(1, ix), NO); em = torch.where(ok, emit.gather(1, ix), NO)  # diagonals frame + tokens = d
    a = torch.full((B, U1), NO, device=dev); a[:, 0] = 0; out = [a]
    for i in range(D): x, y = a + bk[:, i], a + em[:, i]; a = torch.logaddexp(x, torch.nn.functional.pad(y[:, :-1], (1, 0), value=2 * NO)).clamp_min(4 * NO); out.append(a)
    return -torch.stack(out, 1)[torch.arange(B, device=dev), valid + u, u]


if __name__ == "__main__":  # against the sum over every alignment, one by one
    import itertools, math; torch.manual_seed(0)
    for _ in range(40):
        T, U = 5, 3; lp = torch.randn(T, U + 1, 4).log_softmax(-1); tk = torch.randint(0, 3, (U,)); first = torch.sort(torch.randint(0, 4, (U,))).values; last = torch.maximum(torch.sort(torch.randint(0, 5, (U,))).values, first).cummax(0).values; s = []
        for fr in itertools.product(range(T), repeat=U):
            if list(fr) == sorted(fr) and all(first[i] <= fr[i] <= last[i] for i in range(U)): s.append(sum(lp[fr[i], i, tk[i]] for i in range(U)) + sum(lp[t, sum(f <= t for f in fr), 3] for t in range(T)))
        bl, em = lp[None, ..., 3], torch.cat([torch.stack([lp[:, i, tk[i]] for i in range(U)], 1), torch.zeros(T, 1)], 1)[None]; m, lo = points(first[None], last[None], torch.tensor([U]), torch.tensor([T]), T); r = loss(torch.where(m, bl, 99.), torch.where(m, em, 99.), first[None], last[None], lo, torch.tensor([U]), torch.tensor([T]))
        assert abs(r.item() + torch.logsumexp(torch.stack(s), 0).item()) < 1e-3, (r, s)
    print("window loss: equal to the sum over all alignments, 40 random cases")
