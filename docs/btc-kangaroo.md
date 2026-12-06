# btc-kangaroo.cjs — honest cost planner for the Bitcoin puzzle addresses

`scripts/btc-kangaroo.cjs` answers one question for a funded puzzle address: **what would it
actually cost to take the money, and is it reachable at all?** It is a planner, not a solver.

```bash
node scripts/btc-kangaroo.cjs                 # plan #71 (the live frontier)
node scripts/btc-kangaroo.cjs --best          # least-infeasible real target in the funded set
node scripts/btc-kangaroo.cjs --ladder        # every funded puzzle: exposure, attack, cost, verdict
node scripts/btc-kangaroo.cjs --puzzle 140 --gpus 1000 --rate 2.24e9
node scripts/btc-kangaroo.cjs --scan          # refresh the pubkey-exposure cache (mempool.space)
node scripts/btc-kangaroo.cjs --json
```

It reads the funded set from `server/data/btc-harvest/items.jsonl` (written by
`scripts/btc-harvest.cjs`) and the pubkey-exposure cache from
`server/data/btc-harvest/puzzle-exposure.json`.

## 1. The one fact that decides everything — public-key exposure

Pollard's kangaroo solves the discrete log `Q = k·G` **given the public key `Q`**, in about
`2·sqrt(W)` group operations, where `W` is the width of the key interval (`2^(n-1)` for puzzle
`#n`). It is what solves these puzzles — *when it can be posed.*

It **cannot** run on an address that has never spent. An unspent P2PKH output publishes only
`hash160(pubkey)`, not the key itself, so there is no `Q` to attack. That leaves only brute
force over the **full** keyspace.

| the address has… | on-chain | attack | cost |
|---|---|---|---|
| **spent** (any outgoing tx) | public key `Q` revealed | **Pollard kangaroo** | `~2^((n-1)/2 + 1)` ops |
| **never spent** (funded only) | only `hash160(pubkey)` | **brute force** | `2^(n-1)` keys |

This is the whole story of the puzzle. Puzzle **#66** was fully spent, so its pubkey was on-chain
and kangaroo found the key in ~40 s (Count ≈ 2^33.9). Puzzle **#71** has never spent — verified
`spent_txo_sum = 0` on mempool.space — so its 7.1 BTC sits behind **2^70 brute force**, not 2^35
kangaroo. That is why 7 BTC can sit there unsolved: it is not cheap, it just *looks* cheap if you
wrongly assume kangaroo applies to it.

The planner reads `chain_stats.spent_txo_sum` per address and picks the correct attack
automatically. `--scan` refreshes the cache (6 workers, retry-on-429); the cache ships with the
repo so a normal run never touches the network.

## 2. What is exact vs assumed

**Exact** (derived only from the puzzle number and the on-chain spend history):
- key interval `[2^(n-1), 2^n)`, width `W = 2^(n-1)`
- expected operations under each attack (`2·sqrt(W)` kangaroo, `W` brute force)
- relative difficulty (exact ratios of `sqrt(W)` — each `+1` puzzle number is `sqrt(2) ≈ 1.41×`)
- the exposure classification

**Assumed** (must be measured on your hardware):
- per-GPU operation rate. Kangaroo walks are memory-latency bound; brute force is compute bound;
  they are different rates. Defaults: `2×10^9` hash/s (brute) and `2.24×10^9` op/s (kangaroo, an
  RTX-3090-class figure). The planner prints a **sensitivity table** across `10^8 … 10^10` per GPU
  and 1/10/100/1000 GPUs, and never prints one wall-clock without stating the rate it used.

## 3. The measured result (2026-12-06)

Scanning all **78 funded** puzzle addresses on chain:

- **72 are NEVER spent** → no public key → brute force `2^(n-1)` → impossible. `#71` (2^70),
  `#72` (2^71), … the whole low/mid range. `#71` at 1000 GPUs × the optimistic `10^10`/s is still
  ~4 years; at a realistic `2×10^9`/s single GPU it is ~18,700 years.
- **6 publish a public key** (each spent a dust amount, exposing `Q`) → kangaroo applies, but they
  are all high: `#140, #145, #150, #155, #160, #256`. The cheapest, **#140, is `~2^70.5` ops —
  ~24 years on 1000 GPUs.** The most valuable funded target, `#160` (16 BTC), is `~2^80.5`.

**Conclusion: not one funded address is reachable.** The 903 BTC is real and public, but it is
locked behind either a full keyspace (unspent) or a 2^70-wide interval (exposed). There is no free
money and no rent-a-GPU path to it at this frontier.

## 4. What would change the answer

- A puzzle address that **spends a dust input** and stays funded, at a **low** `n` (say #71–#80),
  would become kangaroo-eligible at `2^35 – 2^40` ops — hours-to-days on a fleet. Watch exposure.
- A genuine algorithmic break of secp256k1 (not happening; see `docs/btc-qubit.md`).
- More raw hardware does not help: 1000 GPUs buys ~3 orders of magnitude; the cheapest target
  needs ~10 more.

## 5. Boundary

This is read-only analysis over public chain data. It does not brute-force, does not run a
kangaroo solver, and does not touch any wallet it does not own. A real solver (EC point-add
kernels, jump table, distinguished-point merge) is a separate, much larger build — and the math
above says it would not pay for itself at this frontier anyway.
