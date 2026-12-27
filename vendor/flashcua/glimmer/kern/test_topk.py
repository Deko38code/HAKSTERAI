"""gln.cu's top-k against torch.topk (values, and ids up to ties), then its time on the drafter's shape [16, 202048]."""
import ctypes as C, os, torch
D = "cuda"; torch.manual_seed(0)
lib = C.CDLL(os.environ["K_LIB"]); P = C.c_void_p
lib.gln_topk.argtypes = [P, C.c_int, C.c_int, C.c_int, C.c_int, P, P, P, P, P]
sz = (C.c_int * 8)(); lib.gln_topk_sizes(sz)
cand = torch.zeros(64 * sz[0] * 2, device=D); cnt = torch.zeros(64, dtype=torch.int32, device=D)
def topk(x, k):
    R, V = x.shape; vo = torch.empty(R, k, dtype=x.dtype, device=D); io = torch.empty(R, k, dtype=torch.int64, device=D)
    r = lib.gln_topk(x.data_ptr(), R, V, x.stride(0), k, vo.data_ptr(), io.data_ptr(), cand.data_ptr(), cnt.data_ptr(), torch.cuda.current_stream().cuda_stream)
    assert r == 0, r
    return vo, io
for R, V, k, scale in ((16, 202048, 16, 3.0), (16, 202048, 16, 0.01), (3, 4096, 8, 1.0), (16, 202048, 32, 3.0), (1, 202048, 1, 3.0)):
    x = (torch.randn(R, V, device=D) * scale).bfloat16()
    x[:, -48:] = -float("inf")
    vo, io = topk(x, k); torch.cuda.synchronize()
    tv, ti = torch.topk(x.float(), k, dim=-1)
    ok_v = torch.equal(vo.float(), tv); ok_i = torch.equal(x.float().gather(1, io), tv)
    srt = bool((vo.float()[:, :-1] >= vo.float()[:, 1:]).all())
    tie_ok = all(len(set(io[r].tolist())) == k for r in range(R))
    print(f"R {R} V {V} k {k} scale {scale}: values equal {ok_v}  ids give the values {ok_i}  sorted {srt}  distinct ids {tie_ok}  ids equal torch {torch.equal(io, ti)}  counters {cnt.abs().sum().item()}")
x = torch.randn(16, 202048, device=D).bfloat16(); x1 = x[:1].contiguous(); xs = x[:, :8192].contiguous()
for name, f in (("gln topk", lambda: topk(x, 16)), ("gln topk 1 row", lambda: topk(x1, 16)), ("gln topk 16 x 8192", lambda: topk(xs, 16)), ("torch.topk", lambda: torch.topk(x, 16, dim=-1))):
    for _ in range(3): f()
    g = torch.cuda.CUDAGraph()
    with torch.cuda.graph(g):
        for _ in range(20): f()
    torch.cuda.synchronize(); e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
    e0.record(); g.replay(); e1.record(); torch.cuda.synchronize()
    print(f"{name}: {e0.elapsed_time(e1) * 1e3 / 20:.1f} us")
try:
    import flashinfer
    f = lambda: flashinfer.top_k(x, 16, sorted=True, deterministic=True)
    for _ in range(3): f()
    torch.cuda.synchronize(); e0, e1 = torch.cuda.Event(True), torch.cuda.Event(True)
    e0.record()
    for _ in range(20): f()
    e1.record(); torch.cuda.synchronize(); print(f"flashinfer top_k (no graph): {e0.elapsed_time(e1) * 1e3 / 20:.1f} us")
except Exception as e: print("flashinfer:", repr(e)[:100])

