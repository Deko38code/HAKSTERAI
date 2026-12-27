import ctypes as C, os, torch
D = "cuda"; lib = C.CDLL(os.environ["K_LIB"])
lib.fnc_run.argtypes = [C.c_void_p, C.c_size_t, C.c_int, C.c_int, C.c_void_p, C.c_void_p, C.c_void_p, C.c_int, C.c_int]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
w = torch.randint(0, 255, (1 << 30,), dtype=torch.uint8, device=D)
buf = torch.zeros(4096 * 210, dtype=torch.int32, device=D)
for stream, infl, nc, ni in ((0, 4, SMS, 0), (1, 4, SMS, 0), (1, 4, SMS, 16), (1, 2, SMS, 16), (1, 7, SMS, 16)):
    out = torch.zeros(SMS * 5, dtype=torch.int64, device=D); stop = torch.zeros(1, dtype=torch.int32, device=D)
    r = lib.fnc_run(w.data_ptr(), w.numel(), stream, infl, out.data_ptr(), stop.data_ptr(), buf.data_ptr(), nc, ni); assert r == 0, r
    o = out.view(SMS, 5)[:nc].double().cpu() / 1e3
    if ni: o = o[:ni]
    nm = ('stream infl %d' % infl if stream else 'idle         ') + (' (%3d CTAs)' % nc) + (' idle CTAs 0..%d measured' % (ni - 1) if ni else '')
    print(f"{nm}: us median / max: fence alone {o[:, 0].median():.2f} / {o[:, 0].max():.2f}   after 16 stores {o[:, 1].median():.2f} / {o[:, 1].max():.2f}"
          f"   red.release + fence {o[:, 2].median():.2f} / {o[:, 2].max():.2f}   ld.acquire {o[:, 3].median():.2f} / {o[:, 3].max():.2f}   ld.relaxed {o[:, 4].median():.2f} / {o[:, 4].max():.2f}", flush=True)
