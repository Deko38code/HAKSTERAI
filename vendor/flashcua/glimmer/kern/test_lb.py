import ctypes as C, os, torch
D = "cuda"; lib = C.CDLL(os.environ["K_LIB"])
lib.lb_run.argtypes = [C.c_void_p, C.c_size_t, C.c_size_t, C.c_int, C.c_int, C.c_int, C.c_void_p]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
w = torch.randint(0, 255, (3 << 30,), dtype=torch.uint8, device=D)
out = torch.zeros(SMS, dtype=torch.int64, device=D)
flush = torch.empty(512 << 20, dtype=torch.uint8, device=D)
def run(off, S, infl, mode, nc):
    lib.lb_run(w.data_ptr(), off, S, infl, mode, nc, out.data_ptr()); torch.cuda.synchronize()
    o = out[:nc].double().cpu() / 1e3
    return o.max().item(), o.median().item()
for nc in (132, 148):
    for S_mb in (16, 32, 64, 100):
        S = S_mb << 20
        for infl in (4, 8):
            flush.random_(); torch.cuda.synchronize()
            cold = run(0, S, infl, 0, nc)
            warm = run(0, S, infl, 0, nc)
            flush.random_(); torch.cuda.synchronize()
            run(S, S, infl, 1, nc); torch.cuda.synchronize()  # prefetch then read
            pf = run(S, S, infl, 0, nc)
            print(f"nc {nc} S {S_mb:4d} MB infl {infl}: cold {cold[0]:6.2f} us ({S/cold[0]/1e6:5.2f} TB/s)  L2-warm {warm[0]:6.2f} us ({S/warm[0]/1e6:5.2f} TB/s)"
                  f"  after prefetch {pf[0]:6.2f} us ({S/pf[0]/1e6:5.2f} TB/s)", flush=True)
