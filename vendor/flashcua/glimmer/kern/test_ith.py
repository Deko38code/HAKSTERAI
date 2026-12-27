import ctypes as C, os, torch
lib = C.CDLL(os.environ["K_LIB"]); lib.ith_run.argtypes = [C.c_void_p, C.c_void_p, C.c_int]
o = torch.zeros(4, device="cuda"); cyc = torch.zeros(16, dtype=torch.int64, device="cuda")
n = 4096
for _ in range(2): lib.ith_run(o.data_ptr(), cyc.data_ptr(), n); torch.cuda.synchronize()
names = ["FADD", "int lop/shift (3 ops)", "cvt e2m1x2.f32 (+u8 zext, +iadd)", "cvt f16x2.e2m1x2 (+u8)", "cvt f32.f16 (+fadd)", "bf16 round 1 value (+fmul)", "bf16x2 pack 2 values (+iadd)", "rcp.rn", "fmax(abs)", "cvt f32.s32 (+fadd)"]
for k, nm in enumerate(names):
    c = cyc[k].item(); per = c / (n * 8)
    print(f"  {nm:38s}: {per:6.2f} cycles per (warp-step of 16 warps) -> {512 * n * 8 / c:6.1f} ops/clk/SM")
