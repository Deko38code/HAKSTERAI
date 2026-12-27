import ctypes as C, torch, subprocess, os, sys
V="/opt/venv/lib/python3.12/site-packages"
r = subprocess.run("nvcc -O3 -std=c++17 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a -cudart shared -I/kern /kern/bench/stream.cu -lcuda -o /tmp/libs.so", shell=True, capture_output=True, text=True); print(r.stdout[-500:], r.stderr[-1500:])
L = C.CDLL("/tmp/libs.so"); L.stream_bench.restype = C.c_double; L.stream_bench.argtypes = [C.c_void_p, C.c_void_p, *[C.c_int] * 6, C.c_ulonglong, C.c_int]
GB = 12 << 30; w = torch.zeros(GB, dtype=torch.uint8, device="cuda")
def run(name, bytes_=16384, nst=256, ring=8, split=1, pol=1, tens=0, span=GB, nsm=144, seq=False, cluster=0):
    n = span // bytes_; tot = nsm * nst
    if seq: o = torch.arange(tot, device="cuda") % n
    elif cluster: g = torch.randint(0, n // cluster, (tot // cluster + 1,), device="cuda"); o = (g[:, None] * cluster + torch.arange(cluster, device="cuda")).flatten()[:tot]
    else: o = torch.randint(0, n, (tot,), device="cuda")
    o = o.to(torch.int32).contiguous(); ms = L.stream_bench(w.data_ptr(), o.data_ptr(), nst, ring, bytes_, split, pol, tens, span // 128, nsm)
    print(f"{name:62s} {tot * bytes_ / ms / 1e9:6.2f} TB/s", flush=True)
run("16 KB blocks, random in 12 GB, one copy each, ring 8")
run("the same in order", seq=True)
run("18 KB blocks, random", bytes_=18432, span=GB // 18432 * 18432)
run("expert-like: runs of 8 blocks of 18 KB", bytes_=18432, span=GB // 147456 * 147456, cluster=8)
run("16 KB random within 300 MB", span=300 << 20)
run("16 KB random within 60 MB (fits L2?)", span=60 << 20)
for sp in (2, 4, 8, 16): run(f"16 KB random, {sp} copies of {16384 // sp} bytes", split=sp)
run("16 KB random, 2D tensor copy (128 rows of 128 B)", tens=1)
run("16 KB in order, 2D tensor copy", tens=1, seq=True)
run("16 KB random, default eviction", pol=0)
for r_ in (2, 4, 12): run(f"16 KB random, ring {r_}", ring=r_)
run("16 KB random, ring 12, 4 copies", ring=12, split=4)
run("8 KB random, ring 24", bytes_=8192, ring=24, nst=512)
run("16 KB random, 148 SMs", nsm=148)
