import ctypes as C, os, torch
D = "cuda"; lib = C.CDLL(os.environ["K_LIB"])
lib.icb_run.argtypes = [C.c_void_p, C.c_size_t, C.c_int, C.c_int, C.c_void_p, C.c_void_p, C.c_void_p, C.c_int]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
w = torch.randint(0, 255, (1 << 30,), dtype=torch.uint8, device=D)
sink = torch.zeros(SMS * 64, device=D)
for stream, infl in ((0, 4), (1, 4), (1, 7), (1, 2)):
    out = torch.zeros(SMS * 3, dtype=torch.int64, device=D); stop = torch.zeros(1, dtype=torch.int32, device=D)
    r = lib.icb_run(w.data_ptr(), w.numel(), stream, infl, out.data_ptr(), stop.data_ptr(), sink.data_ptr(), SMS); assert r == 0, r
    o = out.view(SMS, 3).double().cpu() / 1e3
    print(f"{'stream infl %d' % infl if stream else 'idle         '}: pass 1 / 2 / 3 us, median {[round(x, 2) for x in o.median(0).values.tolist()]}  max {[round(x, 2) for x in o.max(0).values.tolist()]}", flush=True)
