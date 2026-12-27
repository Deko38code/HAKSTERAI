import ctypes as C, os, torch
D = "cuda"; lib = C.CDLL(os.environ["K_LIB"])
lib.redb_run.argtypes = [C.c_void_p, C.c_int, C.c_int, C.c_int, C.c_int, C.c_void_p]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
M = 39936
y = torch.zeros(16 * M * 2, dtype=torch.float32, device=D)
out = torch.zeros(SMS * 4, dtype=torch.int64, device=D)
for v, nm in ((0, "u64 scalar [t][M]"), (1, "f32 v4 [M][16]"), (2, "f32 scalar [t][M]")):
    for nc, segs in ((1, 1), (1, 8), (SMS, 1), (SMS, 3), (SMS, 8)):
        for _ in range(3): lib.redb_run(y.data_ptr(), M, segs, v, nc, out.data_ptr())
        o = out.view(SMS, 4)[:nc].double() / 1e3
        print(f"{nm:20s} CTAs {nc:3d} x {segs} tiles: issue {o[:, 0].median():6.2f} us (max {o[:, 0].max():6.2f}), issue+fence {o[:, 1].median():6.2f} (max {o[:, 1].max():6.2f})  "
              f"-> {nc * segs * 2048 / o[:, 1].max().item() / 1e3:.2f} G values/s")
