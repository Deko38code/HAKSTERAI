"""The prefill's gated-residual boundary: packing of the weights and the launch of hcp.cu."""
import ctypes as C, os
import torch
P, L = C.c_void_p, C.c_int64
class Args(C.Structure):
    _fields_ = [(n, P) for n in "h out shared sgate inj norm wd wu h2 y inj2 low part ssq scale".split()] + [(n, L) for n in "sh so ss sg si".split()] + [("M", C.c_int), ("eps", C.c_float)]
_lib = None
def lib():
    global _lib
    if _lib is None:
        _lib = C.CDLL(os.environ.get("HCP_LIB", os.environ.get("Q4K_LIB", "/tmp/libhcp.so"))); s = (C.c_int * 4)(); _lib.hcp_sizes(s); assert s[0] == C.sizeof(Args), (s[0], C.sizeof(Args)); _lib.smem = (s[1], s[2]); _lib.hcp_run.argtypes = [P, P, C.c_int]
    return _lib
def _k_major(w, stages):  # [rows, stages x 64] bf16 -> [stage][4 k steps][rows / 8][2][8 rows][8 values]
    return w.reshape(w.shape[0] // 8, 8, stages, 4, 2, 8).permute(2, 3, 0, 4, 1, 5)
def pack_down(w):  # [260.., 8192] -> per stage of 64 columns: 256 rows, then 16 (4 of them the injection's, the others 0)
    tail = torch.cat([w[256:260], w.new_zeros(12, w.shape[1])]); return torch.cat([_k_major(w[:256], 128).reshape(128, -1), _k_major(tail, 128).reshape(128, -1)], 1).contiguous()
def pack_up(w):  # [8192, 256] -> [32 column blocks of 64][4 stages]: the 4 streams' 64 rows
    return torch.stack([_k_major(x, 4) for x in w.reshape(4, 32, 64, 256).permute(1, 0, 2, 3).reshape(32, 256, 256)]).contiguous()
def boundary(h, out, inj, norm, wd, wu, shared=None, sgate=None, eps=1e-6, which=7, buf=None):
    M = h.shape[0]; e = lambda *s, d=torch.bfloat16: torch.empty(*s, dtype=d, device=h.device)
    h2, y, inj2 = e(M, 8192), e(M, 2048), e(M, 4); low, part, ssq, scale = buf or (e((M + 127) // 128 * 128, 256), e(M, 8, 264, d=torch.float32), e(M, 16, d=torch.float32), e(M, 4, d=torch.float32))
    p = lambda t: None if t is None else t.data_ptr(); s = lambda t: 0 if t is None else t.stride(0)
    a = Args(p(h), p(out), p(shared), p(sgate), p(inj), p(norm), p(wd), p(wu), p(h2), p(y), p(inj2), p(low), p(part), p(ssq), p(scale), s(h), s(out), s(shared), s(sgate), s(inj), M, eps)
    rc = lib().hcp_run(torch.cuda.current_stream().cuda_stream, C.byref(a), which)
    if rc: raise RuntimeError(f"hcp: error {rc}")
    return h2, y, inj2
