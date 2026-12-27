import sys
src, out, bchunks = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(src).read()
for h in ('#include <torch/extension.h>\n', '#include <ATen/cuda/CUDAContext.h>\n', '#include <c10/cuda/CUDAGuard.h>\n'):
    assert h in s; s = s.replace(h, '')
i = s.index('// ------------------------------------------------------------------------------------------------ host')
s = s[:i]   # the device code only
import re
s, n = re.subn(r'constexpr int B_CHUNKS = \d+;', f'constexpr int B_CHUNKS = {bchunks};', s); assert n == 1
open(out, 'w').write(s)
