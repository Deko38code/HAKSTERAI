"""Is the engine's text that of the authors' code?   python asr/x2same.py <engine run> <authors' run>"""
import sys
from x2score import *
A = {(r[0], r[1]): r for r in json.load(open(O / f"{sys.argv[1]}.json"))}; B = {(r[0], r[1]): r for r in json.load(open(O / f"{sys.argv[2]}.json"))}; K = [k for k in A if k in B]; same = [k for k in K if A[k][3].split() == B[k][3].split()]; e = n = 0
for k in K: a, b = [clean(x) for x in A[k][3].split()], [clean(x) for x in B[k][3].split()]; e += edits(b, a)[0]; n += len(b)
print(f"{len(same)} of {len(K)} utterances word for word the same; {e} of {n} words differ"); [print("  engine ", A[k][3][:150], "\n  authors", B[k][3][:150]) for k in K if k not in same][:4]
