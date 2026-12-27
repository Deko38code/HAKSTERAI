"""gla.cu against a float32 reference: the verify step's sliding-window attention over a paged KV cache; then its time."""
import ctypes as C, math, os, torch
P = C.c_void_p
lib = C.CDLL(os.environ["K_LIB"])
T, NH, NKV, HD, BS, NB = 16, 32, 2, 128, 256, 96
D = "cuda"


class AArgs(C.Structure):
    _fields_ = [("q", P), ("kv", P), ("sb", C.c_int64), ("sh", C.c_int64), ("sp", C.c_int64), ("bs", C.c_int), ("bt", P), ("seq", P), ("wl", C.c_int),
                ("scale", C.c_float), ("out", P), ("part", P), ("ml", P), ("cnt", P), ("prof", P)]


s = (C.c_int * 8)(); lib.gla_sizes(s)
assert s[0] == C.sizeof(AArgs), (s[0], C.sizeof(AArgs))
GRID, SMEM, KEYS = s[1], s[2], s[3]
print(f"grid {GRID}, smem {SMEM} B, keys covered {KEYS}", flush=True)
torch.manual_seed(0)
kv = (torch.randn(NB, NKV, BS, 2 * HD, device=D) * 0.7).bfloat16()
bt = torch.randperm(NB, device=D).int()
part, ml, cnt = torch.empty(s[4], device=D), torch.empty(2 * s[5], device=D), torch.zeros(s[6], dtype=torch.int32, device=D)
q = (torch.randn(T, NH, HD, device=D) * 1.5).bfloat16()
out = torch.zeros(T, NH, HD, dtype=torch.bfloat16, device=D)
seq_t = torch.zeros(1, dtype=torch.int32, device=D)
scale = 1 / math.sqrt(HD)


def args(wl):
    return AArgs(q=q.data_ptr(), kv=kv.data_ptr(), sb=kv.stride(0), sh=kv.stride(1), sp=kv.stride(2), bs=BS, bt=bt.data_ptr(), seq=seq_t.data_ptr(), wl=wl,
                 scale=scale * math.log2(math.e), out=out.data_ptr(), part=part.data_ptr(), ml=ml.data_ptr(), cnt=cnt.data_ptr())


def run(a):
    r = lib.gla_run(C.byref(a), P(torch.cuda.current_stream().cuda_stream))
    assert r == 0, r


def reference(seq, wl):
    j = torch.arange(seq, device=D)
    blocks = bt[(j // BS).long()].long()
    k = kv[blocks, :, j % BS, :HD].float()   # [seq, NKV, HD]
    v = kv[blocks, :, j % BS, HD:].float()
    pos = seq - T + torch.arange(T, device=D)
    ok = (j[None] <= pos[:, None]) & ((j[None] >= pos[:, None] - wl) if wl >= 0 else True)  # [T, seq]
    kh, vh = k.repeat_interleave(NH // NKV, 1), v.repeat_interleave(NH // NKV, 1)       # [seq, NH, HD]
    s_ = torch.einsum("thd,shd->ths", q.float(), kh) * scale
    s_ = s_.masked_fill(~ok[:, None, :], float("-inf"))
    return torch.einsum("ths,shd->thd", s_.softmax(-1), vh)


for wl in (2047,):
    for seq in (17, 40, 100, 1000, 2047, 2048, 2062, 2063, 2064, 2100, 3000, 9001, 16000, NB * BS):
        seq_t.fill_(seq); out.zero_(); run(args(wl)); torch.cuda.synchronize()
        ref = reference(seq, wl)
        err = ((out.float() - ref).norm() / ref.norm()).item(); mx = (out.float() - ref).abs().max().item()
        out2 = out.clone(); run(args(wl)); torch.cuda.synchronize()
        print(f"window {wl + 1} seq {seq:6d}: rel err {err:.2e}  max abs {mx:.2e}  rerun equal {torch.equal(out, out2)}  counters {cnt.abs().sum().item()}", flush=True)

# time: 52 launches back to back in a graph (each waits for the one before)
seq_t.fill_(12000)
a = args(2047)
g = torch.cuda.CUDAGraph()
s_ = torch.cuda.Stream()
with torch.cuda.stream(s_):
    for _ in range(3): run(a)
    torch.cuda.synchronize()
    with torch.cuda.graph(g, stream=s_):
        for _ in range(52): run(a)
for _ in range(3): g.replay()
torch.cuda.synchronize()
e0, e1 = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
e0.record();
for _ in range(20): g.replay()
e1.record(); torch.cuda.synchronize()
print(f"time per launch (52 in a graph, PDL): {e0.elapsed_time(e1) / 20 / 52 * 1e3:.2f} us", flush=True)
# one launch's phases (globaltimer, ns, from the earliest CTA start); after a launch of the same kind
prof = torch.zeros(GRID * 8, dtype=torch.int64, device=D)
a.prof = prof.data_ptr()
for _ in range(3): run(a); run(a)
torch.cuda.synchronize()
p_ = prof.view(GRID, 8)[:, :6].double(); p_ -= p_[:, 0].min()
names = ["start", "after wait", "K/V + Q loaded", "products done (warp 0)", "past group barrier", "combined"]
for i, n in enumerate(names): print(f"  {n:18s}: min {p_[:, i].min().item() / 1e3:6.2f}  median {p_[:, i].median().item() / 1e3:6.2f}  max {p_[:, i].max().item() / 1e3:6.2f} us")
