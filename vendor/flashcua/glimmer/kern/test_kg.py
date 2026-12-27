"""kg.cu: the streaming NVFP4 GEMM: correct against fp32 math (small M), then its speed on Glimmer's shapes."""
import ctypes, os, torch
from test_knv import D, nvfp4, pack_b
lib = ctypes.CDLL(os.environ["K_LIB"])
lib.kg_run.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_float, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
SMS = torch.cuda.get_device_properties(0).multi_processor_count


def pack_w(q, sc):  # [M, K/2], [M, K/16] -> [M/128][K/256][18432]
    n, k = q.shape
    a = q.reshape(n // 128, 16, 8, k // 128, 4, 2, 16).permute(0, 3, 4, 1, 5, 2, 6).reshape(n // 128, k // 128, 16384)
    b = sc.reshape(n // 128, 4, 32, k // 128, 4, 4).permute(0, 3, 4, 2, 1, 5).reshape(n // 128, k // 128, 2048)
    return torch.cat([a, b], -1).contiguous()


def run(W, B, y, M, K, N, ctas=SMS, ws=1.0, stream=None):
    r = lib.kg_run(W.data_ptr(), B.data_ptr(), y.data_ptr(), ws, M, K, N, ctas, (stream or torch.cuda.current_stream()).cuda_stream)
    assert r == 0, r


for N, M, K in [(16, 1024, 6656), (64, 1024, 6656), (16, 512, 19968), (64, 768, 4096)]:
    w = torch.randn(M, K, device=D); x = torch.randn(N, K, device=D)
    wq, wsc, wv = nvfp4(w); xq, xsc, xv = nvfp4(x)
    W, B = pack_w(wq, wsc), pack_b(xq, xsc).contiguous()
    y = torch.zeros(N, M, device=D); run(W, B, y, M, K, N, ws=0.5); torch.cuda.synchronize()
    ref = 0.5 * (xv @ wv.t())
    print(f"N={N} M={M} K={K}: rel err {((y - ref).norm() / ref.norm()).item():.2e}", flush=True)

for name, M, K, N in [("gate_up", 39936, 6656, 16), ("down", 6656, 19968, 16), ("o (4 pieces)", 6656, 4096, 64), ("qkvg (4 pieces)", 8704, 6656, 64),
                      ("qkvg (3 pieces)", 8704, 6656, 48) if False else ("o (1 piece)", 6656, 4096, 16)]:
    by = M * K * 9 // 16; nc = max(2, int(700e6 // by))
    Ws = [torch.randint(0, 256, (M // 128, K // 256, 18432), dtype=torch.uint8, device=D) for _ in range(nc)]
    for Wc in Ws: Wc[..., 16384:] = torch.randint(0x30, 0x40, (M // 128, K // 256, 2048), dtype=torch.uint8, device=D)
    B = torch.randint(0, 256, (K // 256, N // 8 * 1024 + 2048), dtype=torch.uint8, device=D); B[:, N // 8 * 1024:] = 0x38
    y = torch.zeros(N, M, device=D)
    R = 10 * nc; g = torch.cuda.CUDAGraph(); s = torch.cuda.Stream()
    with torch.cuda.stream(s):
        run(Ws[0], B, y, M, K, N, stream=s); torch.cuda.synchronize()
        with torch.cuda.graph(g, stream=s):
            for i in range(R): run(Ws[i % nc], B, y, M, K, N, stream=s)
    for _ in range(2):
        a, b = torch.cuda.Event(True), torch.cuda.Event(True); a.record(); g.replay(); b.record(); torch.cuda.synchronize()
    us = a.elapsed_time(b) * 1e3 / R
    print(f"{name:16s} M={M:5d} K={K:5d} N={N}: {us:7.2f} us  {by / us / 1e6:5.2f} TB/s  (at 6.6 TB/s: {by / 6.6e6:6.2f} us)", flush=True)
    del Ws
