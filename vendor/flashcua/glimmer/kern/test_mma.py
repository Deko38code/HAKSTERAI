import ctypes as C, os, torch, time
lib = C.CDLL(os.environ["K_LIB"]); lib.mma_run.argtypes = [C.c_void_p, C.c_void_p, C.c_int]
o = torch.zeros(4, device="cuda"); cyc = torch.zeros(64, dtype=torch.int64, device="cuda")
n = 8192
for _ in range(2): lib.mma_run(o.data_ptr(), cyc.data_ptr(), n); torch.cuda.synchronize()
for w in (4, 8, 16):
    c = cyc[w].item(); fl = w * n * 8 * 16 * 8 * 16 * 2
    print(f"  mma.sync m16n8k16 bf16, {w:2d} warps: {fl / c:7.0f} FLOP/clk/SM  -> x148 SMs x 2.03 GHz = {fl / c * 148 * 2.03e9 / 1e12:6.0f} TFLOP/s")
