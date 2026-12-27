"""Phase times inside w4c: for each shape and split, where the time of one launch goes (globaltimer stamps of thread 0 of every CTA)."""
import ctypes, os, torch, numpy as np
from test_w4c import D, lib, nvfp4, repack
lib.glw4c_prof.argtypes = [ctypes.c_void_p]
for n, k, name, S in [(4608, 6656, "qkv", 2), (4608, 6656, "qkv", 1), (6656, 4096, "o", 2), (39936, 6656, "gate_up", 2)]:
    w = torch.randn(n, k, device=D) * 0.02; codes, sc, g, val = nvfp4(w); wq, ws = repack(codes, sc)
    CL = lib.glw4c_clusters(S, 60000); x = torch.randn(16, k, device=D).bfloat16(); y = torch.empty(16, n, device=D, dtype=torch.bfloat16)
    junk = torch.empty(400 << 20, dtype=torch.uint8, device=D)
    for rep in range(3):
        junk.zero_(); torch.cuda.synchronize()
        lib.glw4c_run(x.data_ptr(), k, 16, k, wq.data_ptr(), ws.data_ptr(), g.data_ptr(), n, y.data_ptr(), n, S, CL, torch.cuda.current_stream().cuda_stream); torch.cuda.synchronize()
    buf = np.zeros((2048, 8), dtype=np.uint64); lib.glw4c_prof(buf.ctypes.data)
    b = buf[:CL * S].astype(np.int64); t0 = b[:, 0].min(); b = (b - t0) / 1000.
    nm = ["start", "prefetch+zero", "x arrived", "x converted", "loop done", "cl wait", "sums in", "written"]
    print(f"{name} S={S} CTAs={CL * S}:  " + "  ".join(f"{nm[i]} {np.median(b[:, i]):.2f}/{b[:, i].max():.2f}" for i in range(8)), flush=True)
