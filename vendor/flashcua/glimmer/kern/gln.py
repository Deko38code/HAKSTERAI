"""gln.cu (libgln.so): y[T][N] = x[T][K] W^T for 1 <= T <= 16 rows of bf16 x, W NVFP4 (pack_w's layout) with a global scale per row."""
import ctypes as C
import os

import torch

from glk import pack_w

P, I = C.c_void_p, C.c_int
T = 16
_lib = None
_scratch: dict = {}  # device -> (operand, sums, counters), shared by every call on a stream


def lib():
    global _lib
    if _lib is None:
        _lib = C.CDLL(os.environ.get("GLN_LIB", "/opt/glk/libgln.so"))
        _lib.gln_run.argtypes = [P] * 7 + [I] * 7 + [P, P]
        sz = (I * 8)()
        _lib.gln_sizes(sz)
        _lib.ncnt, _lib.bs = sz[0], sz[1]
        _lib.gln_topk.argtypes = [P, I, I, I, I, P, P, P, P, P]
        _lib.gln_topk_sizes(sz)
        _lib.tk_per_row = sz[0]
        _lib.sms = torch.cuda.get_device_properties(0).multi_processor_count
    return _lib


def ok(n: int, k: int) -> bool:
    return n % 128 == 0 and k % 256 == 0


def pack(weight: torch.Tensor, weight_scale: torch.Tensor, global_scale: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """NVFP4 codes [N, K / 2], e4m3 block scales [N, K / 16] and the global scale -> (packed weights, scales per row)."""
    n, k = weight.shape[0], weight.shape[1] * 2
    dev, L = weight.device, lib()
    b, sums, cnt = _scratch.get(dev, (None, None, None))
    if b is None or b.numel() < k // 256 * L.bs:
        b = torch.zeros(k // 256 * L.bs, dtype=torch.uint8, device=dev)
    if sums is None or sums.numel() < T * n:
        sums = torch.zeros(T * n, dtype=torch.int64, device=dev)
    if cnt is None:
        cnt = torch.zeros(L.ncnt, dtype=torch.int32, device=dev)
    _scratch[dev] = (b, sums, cnt)
    ws = global_scale.float().reshape(1).expand(n).contiguous()
    return pack_w(weight.view(torch.uint8), weight_scale.view(torch.uint8)), ws


def mm(x: torch.Tensor, w: torch.Tensor, ws: torch.Tensor) -> torch.Tensor:
    t, k = x.shape
    n = ws.shape[0]
    assert 1 <= t <= T and x.dtype == torch.bfloat16 and x.stride(1) == 1 and x.stride(0) % 8 == 0 and x.data_ptr() % 16 == 0
    y = torch.empty(t, n, dtype=torch.bfloat16, device=x.device)
    b, sums, cnt = _scratch[x.device]
    L = lib()
    r = L.gln_run(w.data_ptr(), ws.data_ptr(), x.data_ptr(), y.data_ptr(), b.data_ptr(), sums.data_ptr(), cnt.data_ptr(), n, k, t,
                  x.stride(0), n, min(k // 256, 32), L.sms, torch.cuda.current_stream(x.device).cuda_stream, None)
    assert r == 0, r
    return y


_tk: dict = {}  # device -> (candidates, counters) of topk, for up to 64 rows


def topk(x: torch.Tensor, k: int) -> tuple[torch.Tensor, torch.Tensor]:
    """Each row's k <= 32 largest of x [R, V] (bf16, R <= 64): values (x's dtype) and ids (int64), sorted (larger first, then smaller id)."""
    r, v = x.shape
    L = lib()
    assert x.dtype == torch.bfloat16 and x.stride(1) == 1 and r <= 64 and 1 <= k <= 32 and v % 8 == 0 and x.stride(0) % 8 == 0
    if x.device not in _tk:
        _tk[x.device] = (torch.zeros(64 * L.tk_per_row * 2, dtype=torch.float32, device=x.device), torch.zeros(64, dtype=torch.int32, device=x.device))
    cand, cnt = _tk[x.device]
    vo = torch.empty(r, k, dtype=x.dtype, device=x.device)
    io = torch.empty(r, k, dtype=torch.int64, device=x.device)
    e = L.gln_topk(x.data_ptr(), r, v, x.stride(0), k, vo.data_ptr(), io.data_ptr(), cand.data_ptr(), cnt.data_ptr(), torch.cuda.current_stream(x.device).cuda_stream)
    assert e == 0, e
    return vo, io
