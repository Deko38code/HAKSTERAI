"""Totals of an alternating run, with how sure they are (tasks resampled):  score.py <output of bench.py>"""
import collections, random, re, sys
R = collections.defaultdict(lambda: collections.defaultdict(list))
for ok, v, k, t, s, a, r, n in re.findall(r"^(RIGHT|wrong)\s+(\w+)\s+(\d+) (\w+)\s+([\d.]+) s\s+(\d+) actions,\s+(\d+) as a retry,\s+(\d+) noop", open(sys.argv[1], errors="ignore").read(), re.M): R[v][t].append((ok == "RIGHT", float(s), int(a), int(r), int(n)))
V = list(R); T = [t for t in R[V[0]] if all(len(R[v][t]) == len(R[V[0]][t]) for v in V)]; mean = lambda x: sum(x) / max(1, len(x))
for v in V: x = [e for t in T for e in R[v][t]]; print(f"{v:9s} {sum(e[0] for e in x)} of {len(x)} right | per task: {mean([e[2] for e in x]):.2f} actions, {mean([e[3] for e in x]):.2f} as a retry, {mean([e[4] for e in x]):.1f} noop, {mean([e[1] for e in x]):.2f} s, median {sorted(e[1] for e in x)[len(x) // 2]:.2f} s")
for v in V[1:]:
    for i, name in ((0, "right"), (2, "actions"), (3, "retries"), (1, "seconds")):
        d = [mean([e[i] for e in R[v][t]]) - mean([e[i] for e in R[V[0]][t]]) for t in T]; random.seed(0); b = sorted(mean(random.choices(d, k=len(d))) for _ in range(4000)); print(f"   {v} - {V[0]}, {name:8s} {mean(d):+.2f} a task (95 %: {b[100]:+.2f} to {b[3900]:+.2f})")
for v in V: print(v, "wrong:", collections.Counter(t for t in T for e in R[v][t] if not e[0]))
