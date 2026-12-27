import ctypes as C, os, torch
lib = C.CDLL(os.environ["K_LIB"]); D = "cuda"
lib.l2s_stream.argtypes = [C.c_void_p, C.c_size_t, C.c_int, C.c_int, C.c_void_p, C.c_int, C.c_void_p]
lib.l2s_prefetch.argtypes = [C.c_void_p, C.c_size_t, C.c_int, C.c_int, C.c_int, C.c_void_p]
MB = 1 << 20
buf = torch.empty(1024 * MB, dtype=torch.uint8, device=D); flush = torch.empty(1024 * MB, dtype=torch.uint8, device=D)
sink = torch.zeros(1024, dtype=torch.int64, device=D); st = torch.cuda.current_stream().cuda_stream
def ev(): return torch.cuda.Event(enable_timing=True)
def tstream(off, nbytes, ctas=132, chunk=16384, pol=0):
    e0, e1 = ev(), ev(); e0.record()
    assert lib.l2s_stream(buf.data_ptr() + off, nbytes, ctas, chunk, sink.data_ptr(), pol, st) == 0
    e1.record(); torch.cuda.synchronize(); return e0.elapsed_time(e1) * 1e3
def pf(off, nbytes, ctas=148, th=128, chunk=16384):
    assert lib.l2s_prefetch(buf.data_ptr() + off, nbytes, ctas, th, chunk, st) == 0
def cold(): flush.add_(1); torch.cuda.synchronize()
def med(f, n=7):
    v = sorted(f() for _ in range(n)); return v[n // 2]
print("empty launch (8 KB)", "%.2f us" % med(lambda: (cold(), tstream(0, 132 * 16384))[1]))
for S in (32, 64, 96, 141):
    for pol in (0, 1):
        t = med(lambda: (cold(), tstream(0, S * MB, pol=pol))[1])
        print(f"DRAM cold  {S:4d} MB pol {pol}: {t:7.2f} us  {S * MB / t / 1e6:5.2f} TB/s", flush=True)
for S in (16, 32, 48, 64, 96):
    def hot():
        cold(); tstream(0, S * MB); return tstream(0, S * MB)
    t = med(hot)
    print(f"L2 hot (2nd pass) {S:4d} MB: {t:7.2f} us  {S * MB / t / 1e6:5.2f} TB/s", flush=True)
for S in (16, 32, 48, 64, 96):
    def pre():
        cold(); pf(0, S * MB); torch.cuda.synchronize(); return tstream(0, S * MB)
    t = med(pre)
    print(f"prefetched {S:4d} MB: {t:7.2f} us  {S * MB / t / 1e6:5.2f} TB/s", flush=True)
for P in (0, 30, 60, 90):
    def mix():
        cold(); pf(0, P * MB) if P else None; torch.cuda.synchronize(); return tstream(0, 141 * MB)
    t = med(mix)
    print(f"141 MB with the first {P} MB prefetched... (but the CTAs' parts are contiguous: prefetch covers the first CTAs)", f"{t:7.2f} us")
# prefetch spread: every CTA's first P/132 MB
for P in (30, 60, 90):
    per = 141 * MB // 132 // 16384 * 16384
    def mix2():
        cold()
        for c in range(132): pf(c * per, P * MB // 132 // 16384 * 16384, ctas=1, th=64)
        torch.cuda.synchronize(); return tstream(0, 141 * MB)
    t = med(mix2, 5)
    print(f"141 MB, each CTA's first {P}/132 MB prefetched: {t:7.2f} us  {141 * MB / t / 1e6:5.2f} TB/s", flush=True)
# prefetch timing itself
for S in (32, 64):
    def tp():
        cold(); e0, e1 = ev(), ev(); e0.record(); pf(0, S * MB); e1.record(); torch.cuda.synchronize(); return e0.elapsed_time(e1) * 1e3
    print(f"prefetch kernel {S} MB: {med(tp):.2f} us (issue only)")
