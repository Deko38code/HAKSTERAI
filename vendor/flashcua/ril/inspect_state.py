import sys, torch, collections, re
p = sys.argv[1]
s = torch.load(p, map_location="cpu", weights_only=True, mmap=True)
print("top keys:", {k: type(v).__name__ for k, v in s.items()})
print("format_version", s.get("format_version"), "optimizer_step", s.get("optimizer_step"), "applied_sequence_id", s.get("applied_sequence_id"))
P = s["parameters"]
print("parameters:", len(P), "total elements", sum(v.numel() for v in P.values()) / 1e6, "M", "dtypes", collections.Counter(str(v.dtype) for v in P.values()))
names = list(P)
for n in names[:6] + names[-6:]:
    print("  ", n, tuple(P[n].shape), P[n].dtype)
kinds = collections.Counter()
for n, v in P.items():
    m = re.sub(r"\.\d+\.", ".N.", n)
    kinds[(m, tuple(v.shape))] += 1
for (m, sh), c in sorted(kinds.items()):
    print(f"{c:4d} x {m}  {sh}")
b = [n for n in names if "lora_B" in n]
import math
nz = sum(int(P[n].abs().max() > 0) for n in b)
print("lora_B tensors non-zero:", nz, "of", len(b))
g = s.get("gradients"); o = s.get("optimizer")
print("gradients:", type(g).__name__, len(g) if g else 0, "| optimizer keys:", list(o.keys()) if isinstance(o, dict) else type(o).__name__)
