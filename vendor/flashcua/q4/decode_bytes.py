"""What one decode step of Qwen4-35B-A3B has to read, from the checkpoint's tensor sizes (RedHat NVFP4), at 5 TB/s (what v0's megakernel sustains)."""
GB = 1e9; E = 18.1196 / (40 * 256)      # GB per expert
dense = {"linear attention": .5033 + .2517 + .2517 + .004, "sparse attention": .1678 + .0839 + .0131 + .021, "gated residuals (bf16)": 4 * .1678 + .0084, "shared expert + router": .1258 + .0419, "LM head (bf16)": 1.0171}
D = sum(dense.values())
print("dense part, read once per step whatever the number of tokens:", {k: round(v, 2) for k, v in dense.items()}, "=", round(D, 2), "GB")
for T in (1, 4, 8):
    u = 256 * (1 - (1 - 8 / 256) ** T)  # distinct experts per layer if the tokens chose independently (an upper estimate)
    for head, h in (("bf16 head", 1.0171), ("4-bit head", .286)):
        b = D - 1.0171 + h + u * 40 * E; print(f"  {T} tokens, {head}: up to {u:.0f} experts per layer, {b:.1f} GB -> {b / 5 :.2f} ms")
