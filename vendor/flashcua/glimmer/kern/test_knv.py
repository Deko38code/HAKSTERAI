"""knv.cu: one weight tile x N activation rows, NVFP4 x NVFP4 on tcgen05, against fp32 math on the dequantized values."""
import ctypes, os, torch
D = "cuda"; torch.manual_seed(0)
lib = ctypes.CDLL(os.environ["K_LIB"])
E2 = torch.tensor([0, .5, 1, 1.5, 2, 3, 4, 6], device=D)


def nvfp4(w):
    """[n, K] -> codes [n, K/2] (even k low nibble), e4m3 scale bytes [n, K/16], dequantized values (global scale 1)"""
    n, k = w.shape; x = w.float().view(n, k // 16, 16); am = x.abs().amax(-1)
    sc = (am / 6).clamp(max=448).to(torch.float8_e4m3fn); sv = sc.float()[..., None]
    c = ((x.abs() / sv.clamp_min(1e-30))[..., None] - E2).abs().argmin(-1); val = E2[c] * x.sign() * sv
    c = (c | ((x < 0).long() << 3)).to(torch.uint8).view(n, k)
    return c[:, 0::2] | (c[:, 1::2] << 4), sc.view(torch.uint8), val.view(n, k)


def pack_a(q, sc):  # q4k.pack_nv for one expert: [128 n, K/2], [128 n, K/16] -> [K/256][18432]
    n, k = q.shape
    a = q.reshape(n // 128, 16, 8, k // 128, 4, 2, 16).permute(0, 3, 4, 1, 5, 2, 6).reshape(n // 128, k // 128, 16384)
    b = sc.reshape(n // 128, 4, 32, k // 128, 4, 4).permute(0, 3, 4, 2, 1, 5).reshape(n // 128, k // 128, 2048)
    return torch.cat([a, b], -1)[0]


def pack_b(q, sc):  # [N, K/2], [N, K/16] -> [K/256][N/8 * 1024 + 2048]
    n, k = q.shape; S = k // 128
    a = q.view(n // 8, 8, S, 4, 2, 16).permute(2, 0, 3, 4, 1, 5).reshape(S, n * 128)
    s = torch.zeros(128, k // 8, dtype=torch.uint8, device=D); s[:n] = sc
    b = s.view(4, 32, S, 4, 4).permute(2, 3, 1, 0, 4).reshape(S, 2048)
    return torch.cat([a, b], -1)


if __name__ == "__main__":
    for N in (16, 64):
        for S in (1, 4):
            K = 256 * S
            w = torch.randn(128, K, device=D); x = torch.randn(N, K, device=D) * torch.rand(N, 1, device=D) * 4
            wq, ws, wv = nvfp4(w); xq, xs, xv = nvfp4(x)
            st = torch.cat([pack_a(wq, ws), pack_b(xq, xs)], -1).contiguous()
            out = torch.zeros(128, N, device=D)
            r = lib.knv_run(ctypes.c_void_p(st.data_ptr()), S, ctypes.c_void_p(out.data_ptr()), N)
            ref = wv @ xv.t()
            err = ((out - ref).norm() / ref.norm()).item()
            print(f"N={N:2d} K={K:4d} rc={r} rel err {err:.2e}  max |diff| {(out - ref).abs().max().item():.3e}  (|ref| max {ref.abs().max().item():.1f})", flush=True)
            if err > 1e-3:
                bad = ((out - ref).abs() > 1e-2 * ref.abs().max()).nonzero()[:8].tolist(); print("   wrong (row, col):", bad)
