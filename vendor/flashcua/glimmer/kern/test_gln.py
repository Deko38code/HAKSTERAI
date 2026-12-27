"""gln.cu: the W4A16 NVFP4 linear for <= 16 rows against float32 math on the dequantized weights, then its speed on the drafter's shapes."""
import ctypes as C, os, torch
D = "cuda"; torch.manual_seed(0)
lib = C.CDLL(os.environ["K_LIB"])
E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D)
P = C.c_void_p
lib.gln_run.argtypes = [P, P, P, P, P, P, P, C.c_int, C.c_int, C.c_int, C.c_int, C.c_int, C.c_int, C.c_int, P, P]
sz = (C.c_int * 8)(); lib.gln_sizes(sz)
NCNT, B64 = sz[0], sz[1]
SMS = torch.cuda.get_device_properties(0).multi_processor_count


def fp4(x):
    c = (x.abs()[..., None] - E2).abs().argmin(-1)
    return c | ((x < 0) & (c > 0)).long() << 3


def nvfp4(w):  # codes [M, K/2], e4m3 scales [M, K/16], global scale, dequantized
    m, k = w.shape; g = w.abs().max().item() / (6 * 448)
    x = w.float().view(m, k // 16, 16) / g; sc = (x.abs().amax(-1) / 6).to(torch.float8_e4m3fn); sv = sc.float()[..., None]
    c = fp4(torch.where(sv > 0, x / sv, 0)); val = E2[c & 7] * (1 - 2 * (c >> 3)).float() * sv * g
    c = c.to(torch.uint8).view(m, k)
    return c[:, 0::2] | (c[:, 1::2] << 4), sc.view(torch.uint8), g, val.view(m, k)


def pack_w(q, sc):
    n, k = q.shape
    a = q.reshape(n // 128, 16, 8, k // 128, 4, 2, 16).permute(0, 3, 4, 1, 5, 2, 6).reshape(n // 128, k // 128, 16384)
    b = sc.reshape(n // 128, 4, 32, k // 128, 4, 4).permute(0, 3, 4, 2, 1, 5).reshape(n // 128, k // 128, 2048)
    return torch.cat([a, b], -1).contiguous()


KMAX, MMAX = 33280, 39936
buf_b = torch.zeros(KMAX // 256 * B64, dtype=torch.uint8, device=D)
sums = torch.zeros(16 * MMAX, dtype=torch.int64, device=D)
cnt = torch.zeros(NCNT, dtype=torch.int32, device=D)


NQ = int(os.environ.get("NQ", "32"))


def run(W, ws, x, y, M, K, T, ctas=SMS, stream=None, prof=None, nq=None):
    nq = min(K // 256, nq or NQ)
    r = lib.gln_run(W.data_ptr(), ws.data_ptr(), x.data_ptr(), y.data_ptr(), buf_b.data_ptr(), sums.data_ptr(), cnt.data_ptr(),
                    M, K, T, x.stride(0), y.stride(0), nq, ctas, (stream or torch.cuda.current_stream()).cuda_stream, None if prof is None else prof.data_ptr())
    assert r == 0, r


SHAPES = {"qkv": (6144, 6656), "o": (6656, 4096), "gate_up": (39936, 6656), "down": (6656, 19968), "fc": (6656, 33280), "kv": (2048, 6656)}
for name, (M, K) in (SHAPES.items() if os.environ.get("ACC", "1") == "1" else ()):
    # two halves with their own global scale (as merged projections): per-row scales
    w = torch.randn(M, K, device=D) * 0.02; w[M // 2:] *= 3
    parts = [nvfp4(w[:M // 2]), nvfp4(w[M // 2:])]
    W = pack_w(torch.cat([p[0] for p in parts]), torch.cat([p[1] for p in parts]))
    ws = torch.cat([torch.full((M // 2,), p[2], device=D) for p in parts])
    val = torch.cat([p[3] for p in parts])
    for T in (16, 7, 1):
        x = (torch.randn(T, K, device=D) * torch.rand(T, 1, device=D) * 4).bfloat16()
        y = torch.full((T, M), float("nan"), dtype=torch.bfloat16, device=D)
        run(W, ws, x, y, M, K, T); torch.cuda.synchronize()
        ref = x.float() @ val.t()
        y2 = y.clone(); run(W, ws, x, y2, M, K, T); torch.cuda.synchronize()
        err = ((y.float() - ref).norm() / ref.norm()).item()
        print(f"{name:8s} M={M:5d} K={K:5d} T={T:2d}: rel err {err:.2e}  rerun equal {torch.equal(y, y2)}  sums left {int(sums.abs().sum())}  counters {cnt.abs().sum().item()}", flush=True)
    del W, val

for name, (M, K) in SHAPES.items():
    by = M * K * 9 // 16; nc = max(2, int(500e6 // by))
    Ws = [torch.randint(0, 256, (M // 128, K // 256, 18432), dtype=torch.uint8, device=D) for _ in range(nc)]
    for Wc in Ws: Wc[..., 16384:] = torch.randint(0x30, 0x40, (M // 128, K // 256, 2048), dtype=torch.uint8, device=D)
    ws = torch.full((M,), 1e-3, device=D)
    x = torch.randn(16, K, device=D).bfloat16(); y = torch.empty(16, M, dtype=torch.bfloat16, device=D)
    R = 10 * nc; g = torch.cuda.CUDAGraph(); s = torch.cuda.Stream()
    with torch.cuda.stream(s):
        run(Ws[0], ws, x, y, M, K, 16, stream=s); torch.cuda.synchronize()
        with torch.cuda.graph(g, stream=s):
            for i in range(R): run(Ws[i % nc], ws, x, y, M, K, 16, stream=s)
    for _ in range(2):
        a, b = torch.cuda.Event(True), torch.cuda.Event(True); a.record(); g.replay(); b.record(); torch.cuda.synchronize()
    us = a.elapsed_time(b) * 1e3 / R
    print(f"{name:8s} M={M:5d} K={K:5d}: {us:7.2f} us  {by / us / 1e6:5.2f} TB/s  (at 6.1 TB/s: {by / 6.1e6:6.2f} us)", flush=True)
    pr = torch.zeros(SMS * 8, dtype=torch.int64, device=D)
    with torch.cuda.stream(s):
        for _ in range(3): run(Ws[0], ws, x, y, M, K, 16, stream=s); run(Ws[1], ws, x, y, M, K, 16, stream=s, prof=pr)
    torch.cuda.synchronize()
    p = pr.view(SMS, 8).double(); t0 = p[:, 0].min(); p = torch.where(p > 0, (p - t0) / 1e3, 0)
    nq = min(K // 256, NQ); q, st_ = p[:nq], p[nq:]
    f = lambda v: f"{v.min().item():6.2f} {v.median().item():6.2f} {v.max().item():6.2f}"
    print(f"   start: quantizers {f(q[:, 0])} | streaming {f(st_[:, 0])};  quantizers: after wait {f(q[:, 1])}  x in {f(q[:, 3])}  computed {f(q[:, 4])}  fenced {f(q[:, 5])}  signaled {f(q[:, 2])}", flush=True)
    print(f"   streaming: operand {f(st_[:, 3])}  last MMA {f(st_[:, 4])}  last sums {f(st_[:, 5])}  done {f(st_[:, 6])}", flush=True)
    del Ws
