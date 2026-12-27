import os
base = "pear/pear/models/qwen3_5/deploy/blackwell/nvfp4/"
N = os.environ.get("SFB", "26")
p = base + "schedule.py"; s = open(p).read()
a = "B_CHUNKS, SFB_CHUNKS = 35, 20  #"
assert s.count(a) == 1
s = s.replace(a, f"B_CHUNKS, SFB_CHUNKS = 35, {N}  # (SFB_CHUNKS raised from 20 for a 148-SM B300)")
a = '''            "B: an instruction's K chunks"'''
assert s.count(a) == 1
s = s.replace(a, '''            f"B: an instruction's K chunks: needs {max_chunks}, kind {kind}"''')
open(p, "w").write(s)
p = base + "csrc/megakernel.cu"; s = open(p).read()
a = "constexpr int SFB_CHUNKS = 20;"
assert s.count(a) == 1
s = s.replace(a, f"constexpr int SFB_CHUNKS = {N};")
open(p, "w").write(s)
p = base + "runner.py"; s = open(p).read()
a = "                for n in range(hi, lo - 1, -1):\n"
assert s.count(a) == 1
s = s.replace(a, a + "                    if n % 8:  # (the draft's layout only builds for multiples of its 8 KV heads)\n                        continue\n")
s = s.replace('res[n] = "assert " + (str(e)[:50] or "?")', 'res[n] = "assert " + (str(e)[:90] or "?")')
open(p, "w").write(s)
print("patched SFB_CHUNKS ->", N)
