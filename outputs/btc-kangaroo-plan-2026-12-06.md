# Bitcoin puzzle — kangaroo vs brute-force plan
_Generated 2026-12-06 by `scripts/btc-kangaroo.cjs`. Read-only over public chain data._

## Headline: nothing is reachable

All 78 funded puzzle addresses were checked on-chain for public-key exposure. **Not one is crackable.**

```
#88      8.800  hidden   brute-force         2^87  IMPOSSIBLE
#89      8.900  hidden   brute-force         2^88  IMPOSSIBLE
#91      9.100  hidden   brute-force         2^90  IMPOSSIBLE
#92      9.200  hidden   brute-force         2^91  IMPOSSIBLE
#93      9.300  hidden   brute-force         2^92  IMPOSSIBLE
#94      9.400  hidden   brute-force         2^93  IMPOSSIBLE
#96      9.600  hidden   brute-force         2^95  IMPOSSIBLE
#97      9.700  hidden   brute-force         2^96  IMPOSSIBLE
────────────────────────────────────────────────────────────────────────────────────────────────
The catch-22, measured on-chain:
  • 72 low/medium puzzles are NEVER spent → no pubkey → brute force 2^(n-1) → impossible.
  • The only 6 kangaroo-eligible addresses (pubkey exposed) and their real cost:
      #140  14.0000 BTC    ~2^70.50  @1000 GPU → 24 years
      #145  14.5000 BTC    ~2^73.00  @1000 GPU → 134 years
      #150  15.0000 BTC    ~2^75.50  @1000 GPU → 756 years
      #155  15.5001 BTC    ~2^78.00  @1000 GPU → 4,275 years
      #160  16.0012 BTC    ~2^80.50  @1000 GPU → 24,184 years
    The cheapest is ~2^70.5 — decades on any fleet. Not one funded address is reachable.
```

## #71 — the live frontier (what you asked to plan)

```
Bitcoin puzzle #71  1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU
────────────────────────────────────────────────────────────────────────────────
reward        : 7.1020 BTC  ≈ $310,816  (@ $43,764.64/BTC)
pubkey        : HIDDEN (never spent → only hash160 on-chain)
attack        : BRUTE-FORCE
  NEVER spent — only hash160 on-chain, no public key → brute force the full keyspace 2^(n-1)
────────────────────────────────────────────────────────────────────────────────
EXACT cost    : 2^70  (1.181e+21 operations)
key interval  : [2^70, 2^71)   width W = 2^70
────────────────────────────────────────────────────────────────────────────────
WALL-CLOCK at your budget (per-GPU rate is an ASSUMPTION — benchmark yours)
  1 GPU(s) × 2.00e+9 hash/s = 2.00e+9/s
  → 18,704 years
  verdict: IMPOSSIBLE (far beyond any hardware)

  sensitivity (rows = GPUs, cols = per-GPU rate/s):
     gpus |       1e+8       1e+9       2e+9      1e+10
       1 |    3.7e+5y    3.7e+4y    1.9e+4y      3741y
      10 |    3.7e+4y      3741y      1870y       374y
     100 |      3741y       374y       187y        37y
    1000 |       374y        37y        19y         4y
────────────────────────────────────────────────────────────────────────────────
Kangaroo is NOT available here: the address has never spent, so the public key is not
on-chain and the DLP cannot be posed. This is full-keyspace brute force. Not feasible.

The least-infeasible real target in the set is #140 (lowest exposed). Run --best to plan it.
```

## Least-infeasible real target (#140, kangaroo-eligible)

```
Bitcoin puzzle #140  1QKBaU6WAeycb3DbKbLBkX7vJiaS8r42Xo
────────────────────────────────────────────────────────────────────────────────
reward        : 14.0000 BTC  ≈ $612,706  (@ $43,764.64/BTC)
pubkey        : EXPOSED (address has spent → kangaroo applies)
attack        : KANGAROO
  pubkey exposed (address has spent) — Pollard kangaroo, ~2*sqrt(W) group ops
────────────────────────────────────────────────────────────────────────────────
EXACT cost    : ~2^70.50  (1.670e+21 operations)
key interval  : [2^139, 2^140)   width W = 2^139
────────────────────────────────────────────────────────────────────────────────
WALL-CLOCK at your budget (per-GPU rate is an ASSUMPTION — benchmark yours)
  1 GPU(s) × 2.24e+9 op/s = 2.24e+9/s
  → 23,617 years
  verdict: IMPOSSIBLE (far beyond any hardware)

  sensitivity (rows = GPUs, cols = per-GPU rate/s):
     gpus |       1e+8       1e+9       2e+9      1e+10
       1 |    5.3e+5y    5.3e+4y    2.4e+4y      5290y
      10 |    5.3e+4y      5290y      2362y       529y
     100 |      5290y       529y       236y        53y
    1000 |       529y        53y        24y         5y
────────────────────────────────────────────────────────────────────────────────
Kangaroo applies (pubkey is known), but the interval is still astronomically wide.
```
