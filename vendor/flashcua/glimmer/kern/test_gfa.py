"""gfa.cu (full causal attention of a verify step) against a float reference, then its time over the RIL prompt lengths."""
import ctypes as C, os, torch
D = "cuda"; torch.manual_seed(0)
lib = C.CDLL(os.environ["K_LIB"]); P = C.c_void_p
lib.gfa_args.argtypes = [P, P, P, C.c_int64, C.c_int64, C.c_int64, C.c_int64, C.c_int, P, P, P, P, P, P, C.c_int, C.c_float]
lib.gfa_launch.argtypes = [P, P]
T, NH, NKV, HD = 16, 32, 2, 128
CTAS = int(os.environ.get("CTAS", "148"))
sz = (C.c_int * 8)(CTAS); lib.gfa_sizes(sz)
BS = int(os.environ.get("BS", "32"))
args = (C.c_char * (sz[1] + 64))(); argp = (C.addressof(args) + 63) // 64 * 64
part = torch.zeros(sz[2], device=D); pl = torch.zeros(sz[3], device=D); cnt = torch.zeros(2, dtype=torch.int32, device=D)
scale = HD ** -0.5
def rms(x): return x * torch.rsqrt(x.float().pow(2).mean(-1, keepdim=True) + 1e-6).to(x.dtype)
def case(seq):
    nb = (seq + BS - 1) // BS + 3
    cache = torch.randn(nb, NKV, BS, 2 * HD, device=D).bfloat16()
    cache[..., :HD] = rms(cache[..., :HD].float()).bfloat16()
    bt = torch.randperm(nb, device=D)[: (seq + BS - 1) // BS].int().contiguous()
    q = (rms(torch.randn(T, NH, HD, device=D)) * 3.87)
    # (some queries close to some keys: peaked rows)
    pos = torch.randint(0, seq, (T, NH), device=D)
    kk = cache[bt[pos // BS].long(), torch.arange(NH, device=D)[None] // 16, pos % BS, :HD].float()
    q = (rms(q + 4 * kk * (torch.rand(T, NH, 1, device=D) < 0.5)) * 3.87).bfloat16().contiguous()
    sl = torch.tensor([seq], dtype=torch.int32, device=D)
    return cache, bt, q, sl
def ref(cache, bt, q, seq):
    rows = torch.arange(seq, device=D)
    kv = cache[bt[rows // BS].long(), :, rows % BS].float()  # [seq][NKV][256]
    k, v = kv[..., :HD], kv[..., HD:]
    s = torch.einsum("thd,khd->thk", q.float(), k.repeat_interleave(16, 1)) * scale
    mask = rows[None, :] > (seq - T + torch.arange(T, device=D))[:, None]
    s = s.masked_fill(mask[:, None], -float("inf"))
    return torch.einsum("thk,khd->thd", s.softmax(-1), v.repeat_interleave(16, 1))
def run(cache, bt, q, sl, out):
    r = lib.gfa_args(argp, q.data_ptr(), cache.data_ptr(), cache.shape[0], cache.stride(0), cache.stride(1), cache.stride(2), BS, bt.data_ptr(), sl.data_ptr(),
                     out.data_ptr(), part.data_ptr(), pl.data_ptr(), cnt.data_ptr(), CTAS, scale * 1.4426950408889634)
    assert r == 0, r
    r = lib.gfa_launch(argp, torch.cuda.current_stream().cuda_stream)
    assert r == 0, r
for seq in (16, 17, 100, 1000, 3954, 9000, 34560):
    cache, bt, q, sl = case(seq)
    out = torch.full((T, NH, HD), float("nan"), device=D).bfloat16()
    run(cache, bt, q, sl, out); torch.cuda.synchronize()
    o = ref(cache, bt, q, seq)
    err = (out.float() - o).abs().max().item()
    print(f"seq {seq:6d}: max err {err:.2e}  (|ref| max {o.abs().max().item():.2f})  nan {out.isnan().any().item()}  counters {cnt.tolist()}")
for seq in (3954, 8192, 16384, 34560):
    cache, bt, q, sl = case(seq)
    out = torch.empty(T, NH, HD, device=D).bfloat16()
    for _ in range(3): run(cache, bt, q, sl, out)
    g = torch.cuda.CUDAGraph()
    with torch.cuda.graph(g):
        for _ in range(20): run(cache, bt, q, sl, out)
    torch.cuda.synchronize(); e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
    e0.record(); g.replay(); e1.record(); torch.cuda.synchronize()
    print(f"gfa seq {seq}: {e0.elapsed_time(e1) * 1e3 / 20:.1f} us")

if os.environ.get("DBG"):
    import numpy as np
    pp = (C.c_ulonglong * (160 * 16))()
    names = ["start", "tmem", "Q in", "chunk 0 in", "MMAs issued", "O done", "sums out", "barrier", "end"]
    for seq in (3954, 34560):
        cache, bt, q, sl = case(seq)
        out = torch.empty(T, NH, HD, device=D).bfloat16()
        for _ in range(3): run(cache, bt, q, sl, out)
        torch.cuda.synchronize(); torch.cuda._sleep(1000000); run(cache, bt, q, sl, out); torch.cuda.synchronize()
        lib.gfa_prof(pp)
        a = np.array(pp[:CTAS * 16], dtype=np.int64).reshape(CTAS, 16)[:, :9].astype(np.float64)
        t0 = a[:, 0].min()
        a = (a - t0) / 1e3
        print(f"seq {seq}: " + "  ".join(f"{n} {np.median(a[:, i]):.2f}/{a[:, i].max():.2f}" for i, n in enumerate(names)))
