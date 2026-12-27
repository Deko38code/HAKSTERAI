import ctypes as C, os, torch
D = "cuda"; lib = C.CDLL(os.environ["K_LIB"])
lib.lb_run.argtypes = [C.c_void_p, C.c_size_t, C.c_size_t, C.c_int, C.c_int, C.c_int, C.c_void_p]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
w = torch.randint(0, 255, (3 << 30,), dtype=torch.uint8, device=D)
out = torch.zeros(SMS, dtype=torch.int64, device=D)
flush = torch.empty(512 << 20, dtype=torch.uint8, device=D)
S = 150 << 20
for nc in (64, 80, 96, 108, 116, 124, 132, 148):
    row = []
    for infl in (4, 6, 8):
        ts = []
        for r in range(3):
            flush.random_(); torch.cuda.synchronize()
            lib.lb_run(w.data_ptr(), (r % 3) * S, S, infl, 0, nc, out.data_ptr()); torch.cuda.synchronize()
            ts.append(out[:nc].double().max().item() / 1e3)
        t = min(ts); row.append(f"infl {infl}: {S / t / 1e6:5.2f} TB/s")
    print(f"nc {nc:3d}  " + "   ".join(row), flush=True)
