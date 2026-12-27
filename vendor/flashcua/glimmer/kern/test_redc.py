import ctypes as C, os, torch
D = "cuda"; lib = C.CDLL(os.environ["K_LIB"])
lib.redc_run.argtypes = [C.c_void_p, C.c_size_t, C.c_void_p, C.c_int, C.c_int, C.c_int, C.c_int, C.c_void_p, C.c_void_p, C.c_int]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
w = torch.randint(0, 255, (1 << 30,), dtype=torch.uint8, device=D)
M = 39936; R = 6
for v, nm in ((0, "u64 red"), (1, "f32 red"), (2, "u64 st ")):
    for stream in (0, 1, 4, 2):
        y = torch.zeros(16 * M, dtype=torch.int64, device=D); out = torch.zeros(SMS * R * 2, dtype=torch.int64, device=D); stop = torch.zeros(1, dtype=torch.int32, device=D)
        r = lib.redc_run(w.data_ptr(), w.numel(), y.data_ptr(), M, stream, R, v, out.data_ptr(), stop.data_ptr(), SMS); assert r == 0, r
        o = out.view(SMS, R, 2)[:, 1:].double().reshape(-1, 2).cpu() / 1e3
        q = torch.tensor([.5, .9, .99, 1.0], dtype=torch.float64)
        print(f"{nm} {('stream %d in flight' % (stream if stream > 1 else 7)) if stream else 'idle               '}: issue us p50/90/99/max {[round(x, 2) for x in torch.quantile(o[:, 0], q).tolist()]}   visible {[round(x, 2) for x in torch.quantile(o[:, 1], q).tolist()]}", flush=True)
