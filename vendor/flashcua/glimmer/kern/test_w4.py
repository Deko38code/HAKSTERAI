"""The W4A16 small-M kernel against fp32 math on the dequantized weights, and its speed on Glimmer's attention shapes."""
import ctypes, os, torch
D = "cuda"; torch.manual_seed(0)
lib = ctypes.CDLL(os.environ["K_LIB"])
lib.glw4_run.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int,
                         ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D)
SMS = torch.cuda.get_device_properties(0).multi_processor_count


def nvfp4(w):
    """[N, K] -> codes [N, K/2] (even k in the low nibble), e4m3 scales [N, K/16], global scale, dequantized values"""
    n, k = w.shape; x = w.float().view(n, k // 16, 16); am = x.abs().amax(-1); g = am.amax() / (6 * 448)
    sc = (am / 6 / g).to(torch.float8_e4m3fn); sv = sc.float()[..., None] * g
    c = ((x.abs() / sv.clamp_min(1e-30))[..., None] - E2).abs().argmin(-1); val = E2[c] * x.sign() * sv
    c = (c | ((x < 0).long() << 3)).to(torch.uint8).view(n, k)
    return c[:, 0::2] | (c[:, 1::2] << 4), sc, g.float().reshape(1), val.view(n, k)


def repack(codes, sc):
    n, k2 = codes.shape; kc = k2 // 64
    wq = codes.view(n // 8, 8, kc, 8, 2, 4).permute(0, 2, 1, 5, 3, 4).contiguous()     # [n8][kc][g][t][s][e]
    ws = sc.view(torch.uint8).view(n // 8, 8, kc, 8).permute(0, 2, 1, 3).contiguous()  # [n8][kc][g][s]
    return wq, ws


ACC = torch.zeros(16 * 40960, device=D); CNT = torch.zeros(40960 // 16, dtype=torch.int32, device=D)


def run(x, wq, ws, g, n, y, S, ctas):
    m, k = x.shape
    r = lib.glw4_run(x.data_ptr(), x.stride(0), m, k, wq.data_ptr(), ws.data_ptr(), g.data_ptr(), n, y.data_ptr(), y.stride(0), ACC.data_ptr(), CNT.data_ptr(), S, ctas,
                     torch.cuda.current_stream().cuda_stream)
    assert r == 0, r


SHAPES = [(4608, 6656, "qkv"), (8704, 6656, "qkv+gate"), (4096, 6656, "gate"), (6656, 4096, "o"), (39936, 6656, "gate_up"), (6656, 19968, "down")]
SPLIT = {"qkv": 4, "qkv+gate": 4, "gate": 4, "o": 4, "gate_up": 13, "down": 12}
if os.environ.get("SPLIT"): SPLIT = {k: int(os.environ["SPLIT"]) for k in SPLIT}
CTAS = int(os.environ.get("CTAS", SMS))
for n, k, name in SHAPES:
    S = SPLIT[name]
    while (k // 128) % S: S -= 1
    w = torch.randn(n, k, device=D) * 0.02
    codes, sc, g, val = nvfp4(w); wq, ws = repack(codes, sc)
    for m in (1, 4, 16):
        x = torch.randn(m, k, device=D).bfloat16()
        y = torch.empty(m, n, device=D, dtype=torch.bfloat16)
        run(x, wq, ws, g, n, y, S, CTAS); run(x, wq, ws, g, n, y, S, CTAS)
        ref = x.float() @ val.t()
        err = ((y.float() - ref).norm() / ref.norm()).item()
        print(f"{name:9s} N={n:5d} K={k:5d} M={m:2d} S={S:2d}  rel err {err:.2e}  max {(y.float() - ref).abs().max().item():.3e}", flush=True)
    # speed: enough copies of the weights that L2 (~190 MB on a B300) holds none of them between uses
    nc = max(2, int(600e6 // (n * k * 9 / 16)))
    cp = [(wq.clone(), ws.clone()) for _ in range(nc)]
    x = torch.randn(16, k, device=D).bfloat16(); y = torch.empty(16, n, device=D, dtype=torch.bfloat16)
    R = 20 * nc; gr = torch.cuda.CUDAGraph(); s_ = torch.cuda.Stream()
    with torch.cuda.stream(s_):
        run(x, cp[0][0], cp[0][1], g, n, y, S, CTAS); torch.cuda.synchronize()
        with torch.cuda.graph(gr, stream=s_):
            for i in range(R): run(x, cp[i % nc][0], cp[i % nc][1], g, n, y, S, CTAS)
    for reps in range(2):
        st, en = torch.cuda.Event(True), torch.cuda.Event(True)
        st.record(); gr.replay(); en.record(); torch.cuda.synchronize()
    us = st.elapsed_time(en) * 1e3 / R; by = n * k * 9 / 16
    print(f"{name:9s} M=16: {us:7.2f} us   {by / us / 1e6:6.2f} TB/s   (bytes at 7.6 TB/s: {by / 7.6e6:6.2f} us)", flush=True)
    del cp
