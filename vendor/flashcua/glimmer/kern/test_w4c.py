"""w4c (cluster W4A16 GEMM for M <= 16) against fp32 math on the dequantized weights, and its speed on Glimmer's shapes."""
import ctypes, os, torch
D = "cuda"; torch.manual_seed(0)
lib = ctypes.CDLL(os.environ["K_LIB"])
lib.glw4c_run.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int,
                          ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D)


def nvfp4(w):
    n, k = w.shape; x = w.float().view(n, k // 16, 16); am = x.abs().amax(-1); g = am.amax() / (6 * 448)
    sc = (am / 6 / g).to(torch.float8_e4m3fn); sv = sc.float()[..., None] * g
    c = ((x.abs() / sv.clamp_min(1e-30))[..., None] - E2).abs().argmin(-1); val = E2[c] * x.sign() * sv
    c = (c | ((x < 0).long() << 3)).to(torch.uint8).view(n, k)
    return c[:, 0::2] | (c[:, 1::2] << 4), sc, g.float().reshape(1), val.view(n, k)


def repack(codes, sc):
    n, k2 = codes.shape; kc = k2 // 64
    wq = codes.view(n // 32, 4, 8, kc, 8, 2, 4).permute(0, 3, 1, 2, 6, 4, 5).contiguous()        # [nb][kc][j][g][t][s][e]
    ws = sc.view(torch.uint8).view(n // 32, 4, 8, kc, 8).permute(0, 3, 1, 2, 4).contiguous()   # [nb][kc][j][g][s]
    return wq, ws


SHAPES = [(4608, 6656, "qkv"), (8704, 6656, "qkv+gate"), (4096, 6656, "gate"), (6656, 4096, "o"), (39936, 6656, "gate_up"), (6656, 19968, "down")]
SS = [int(s) for s in os.environ.get("SS", "1,2,4").split(",")]
NCL = {}


def clusters(S, smem):
    if (S, smem) not in NCL: NCL[S, smem] = lib.glw4c_clusters(S, smem)
    return NCL[S, smem]


if __name__ == "__main__":
    for n, k, name in SHAPES:
        w = torch.randn(n, k, device=D) * 0.02
        codes, sc, g, val = nvfp4(w); wq, ws = repack(codes, sc)
        nc = max(2, int(600e6 // (n * k * 9 / 16)))
        cp = [(wq.clone(), ws.clone()) for _ in range(nc)]
        for S in SS:
            if (k // 128) % S: continue
            CL = clusters(S, 120000 if S == 1 and k > 8000 else 60000)
            if CL <= 0: print(name, "S", S, "no clusters", CL); continue
            ok = True
            for m in (1, 5, 16):
                x = torch.randn(m, k, device=D).bfloat16(); y = torch.full((m, n), float("nan"), device=D, dtype=torch.bfloat16)
                r = lib.glw4c_run(x.data_ptr(), k, m, k, wq.data_ptr(), ws.data_ptr(), g.data_ptr(), n, y.data_ptr(), n, S, CL, torch.cuda.current_stream().cuda_stream)
                torch.cuda.synchronize()
                if r: print(name, "S", S, "launch error", r); ok = False; break
                ref = x.float() @ val.t(); err = ((y.float() - ref).norm() / ref.norm()).item()
                if not err < 4e-3: print(f"{name} S={S} M={m}: rel err {err:.2e}"); ok = False
            if not ok: continue
            x = torch.randn(16, k, device=D).bfloat16(); y = torch.empty(16, n, device=D, dtype=torch.bfloat16)
            R = 20 * nc; gr = torch.cuda.CUDAGraph(); s_ = torch.cuda.Stream()
            with torch.cuda.stream(s_):
                with torch.cuda.graph(gr, stream=s_):
                    for i in range(R): lib.glw4c_run(x.data_ptr(), k, 16, k, cp[i % nc][0].data_ptr(), cp[i % nc][1].data_ptr(), g.data_ptr(), n, y.data_ptr(), n, S, CL, s_.cuda_stream)
            for _ in range(2):
                st, en = torch.cuda.Event(True), torch.cuda.Event(True); st.record(); gr.replay(); en.record(); torch.cuda.synchronize()
            us = st.elapsed_time(en) * 1e3 / R; by = n * k * 9 / 16
            print(f"{name:9s} S={S} clusters={CL:3d}  correct  M=16: {us:7.2f} us  {by / us / 1e6:5.2f} TB/s  (bytes at 6.6 TB/s {by / 6.6e6:6.2f} us)", flush=True)
        del cp
