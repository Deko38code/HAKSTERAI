import ctypes as C, os, torch
D = "cuda"
lib = C.CDLL(os.environ["K_LIB"])
lib.lat_run.argtypes = [C.c_void_p, C.c_size_t] + [C.c_void_p] * 5 + [C.c_int, C.c_int]
SMS = torch.cuda.get_device_properties(0).multi_processor_count
w = torch.randint(0, 255, (1 << 30,), dtype=torch.uint8, device=D)
n = 1 << 18; perm = torch.randperm(n, device=D)
chase = torch.empty(n, dtype=torch.int32, device=D); chase[perm] = torch.roll(perm, -1).int()  # one cycle through 1 MB
names = ["L2 chase relaxed", "L2 chase acquire", "flag round trip (release/acquire)", "flag round trip (relaxed)", "red.u64 -> visible",
         "16 reds + st.release", "fence.proxy.async.global", "fence.acq_rel.gpu", "fence.sc.gpu", "HBM load (relaxed)"]
for load in (0, 1):
    flag = torch.zeros(128, dtype=torch.int32, device=D); res = torch.zeros(16, dtype=torch.int32, device=D)
    acc = torch.zeros(1024, dtype=torch.int64, device=D); stop = torch.zeros(1, dtype=torch.int32, device=D)
    chase.add_(0); torch.cuda.synchronize()
    r = lib.lat_run(w.data_ptr(), w.numel(), flag.data_ptr(), chase.data_ptr(), res.data_ptr(), acc.data_ptr(), stop.data_ptr(), load, SMS)
    assert r == 0, r
    print(f"--- {'147 SMs streaming weights' if load else 'idle GPU'} (ns):")
    for nm, v in zip(names, res.tolist()): print(f"   {nm:36s} {v}")
