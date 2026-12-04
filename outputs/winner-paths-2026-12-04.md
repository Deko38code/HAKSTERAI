# Winner-path research — 2026-12-04 10:32Z

Read-only analysis over the bot's own stored history. Research, not advice: every
figure below is measured from stored rows or reported as null.

## 1. What history we actually hold

- KIMCHI token: **4114 snapshots**, 2026-11-29T16:09 → 2026-12-04T10:32 (114.4 h)
- Coin board: **21239 scored cycles** across 33 coins, 2263 cycles, 2026-11-29T16:20 → 2026-12-04T10:30

## 2. KIMCHI path, segmented

A leg ends when price retraces 8% from its extreme.

| leg | direction | from | to | move | hours |
|---|---|---|---|---:|---:|
| 1 | up | 11-29T16:09 | 11-29T21:55 | +10.27% | 5.8 |
| 2 | down | 11-29T21:55 | 11-29T23:17 | -11.02% | 1.4 |
| 3 | up | 11-29T23:17 | 11-30T00:23 | +13.66% | 1.1 |
| 4 | down | 11-30T00:23 | 12-01T00:25 | -23.61% | 24.0 |
| 5 | up | 12-01T00:25 | 12-01T01:55 | +24.01% | 1.5 |
| 6 | down | 12-01T01:55 | 12-01T13:48 | -14.17% | 11.9 |
| 7 | up | 12-01T13:48 | 12-01T20:32 | +20.92% | 6.7 |
| 8 | down | 12-01T20:32 | 12-02T06:40 | -16.37% | 10.1 |
| 9 | up | 12-02T06:40 | 12-02T15:02 | +9.40% | 8.4 |
| 10 | down | 12-02T15:02 | 12-03T00:51 | -11.33% | 9.8 |
| 11 | up | 12-03T00:51 | 12-03T04:20 | +8.28% | 3.5 |
| 12 | down | 12-03T04:20 | 12-03T11:59 | -30.16% | 7.6 |
| 13 | up | 12-03T11:59 | 12-03T16:19 | +20.82% | 4.3 |
| 14 | down | 12-03T16:19 | 12-03T20:11 | -15.08% | 3.9 |
| 15 | up | 12-03T20:11 | 12-03T22:41 | +9.70% | 2.5 |
| 16 | down | 12-03T22:41 | 12-04T08:37 | -15.96% | 9.9 |
| 17 | up | 12-04T08:37 | 12-04T09:19 | +22.70% | 0.7 |
| 18 | down | 12-04T09:19 | 12-04T10:32 | -11.19% | 1.2 |

### The top fingerprint (measured)

- Peak **$0.001423** at 2026-11-30T00:23; trough **$0.0008118** at 2026-12-04T08:37 → **-42.95%**
- Open of the stored window $0.001276 → peak $0.001423: **+11.52%** (the peak is where the recorded run ends)
- Vault token balance at peak **750062914.518128** → at trough **750062914.518128** (a change here is a distribution; no change means the drawdown was not that holder)

### What preceded KIMCHI's own up-legs

Each leg (an 8% retrace ends one) is one observation: **9 up, 9 down**. State measured at the leg's start.

| state at leg start | before an up-leg | before a down-leg | n (up/down) |
|---|---:|---:|---|
| 6h momentum | -9.5% | 9.9% | 8/8 |
| 24h momentum | -17.2% | -0.3% | 7/7 |
| volume vs 6h median | 0.96× | 1.07× | 9/9 |
| position in 24h range | 6% | 72% | 8/9 |
| drawdown from 24h high | -17.7% | -6.5% | 9/9 |
| buys/sells | 0.92 | 0.99 | 9/9 |
| tx burst | 1.02× | 93.25× | 9/9 |
| 24h liquidity change | -10.5% | -0.5% | 7/7 |

_Nine against nine is far too small to call a rule. It is a starting hypothesis to test on
more tokens, not a signal to trade._

## 3. Backtest — which entry states preceded the best forward returns

Baseline over **21239** coin-cycles: mean forward 24 h **-2.08%**, median **-1.82%**. "Best" = forward 24 h ≥ **+2.35%** (top decile of this window).

| feature | n | top-quintile fwd24h | rest | lift | hit-rate top vs all | shape |
|---|---:|---:|---:|---:|---|---|
| 1h momentum | 21239 | -1.91% | -2.12% | +0.17% | 14.0% vs 10.0% | mixed |
| 6h momentum | 21239 | -1.67% | -2.18% | +0.41% | 6.5% vs 10.0% | mixed |
| 24h momentum | 21239 | -1.77% | -2.16% | +0.31% | 7.1% vs 10.0% | mixed |
| volume vs its 6h median | 21239 | -1.86% | -2.14% | +0.22% | 8.7% vs 10.0% | mixed |
| volume 3h trend | 21216 | -0.62% | -2.45% | +1.47% | 13.9% vs 10.0% | mixed |
| drawdown from 24h high | 21239 | -1.47% | -2.23% | +0.61% | 0.9% vs 10.0% | mixed |
| position in 24h range | 21238 | -1.88% | -2.13% | +0.20% | 1.8% vs 10.0% | mixed |
| 24h strength vs BTC | 21239 | -1.70% | -2.18% | +0.38% | 14.6% vs 10.0% | mixed |
| rank improvement (24h) | 21239 | -2.05% | -2.32% | +0.03% | 10.2% vs 10.0% | falling |

**Combined score (weights: measured-lift).** The top 1% of scored cycles (score ≥ 0.87) returned **-0.49%** over the next 24 h, versus **-2.08%** for every cycle, and landed in the best decile **3.3%** of the time versus **10.0%** at baseline.

**The ten biggest winners of the window, and the state right before each run:**

| asset | at | fwd 24h | fwd 6h | 1h mom | 6h mom | vol×6h | range pos | vs BTC |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| zcash | 12-03T10:30 | +30.53% | +25.17% | +0.31% | -7.20% | 1.19× | 13% | +0.57% |
| zcash | 12-02T22:44 | +25.87% | -0.89% | -0.36% | -1.17% | 0.96× | 2% | -4.93% |
| zcash | 12-02T16:36 | +15.67% | -0.86% | -0.12% | -1.49% | 0.97× | 2% | -5.54% |
| bitway | 12-02T09:38 | +14.99% | +2.45% | -1.03% | -4.29% | 0.72× | 48% | +12.31% |
| zcash | 11-30T19:39 | +14.38% | +8.05% | -1.07% | -0.52% | 0.99× | 62% | +4.78% |
| near | 12-02T15:36 | +13.27% | +5.50% | -0.32% | +0.32% | 0.96× | 11% | -1.25% |
| near | 11-30T18:39 | +12.50% | +5.07% | -0.67% | -0.34% | 0.91× | 57% | +2.40% |
| hyperliquid | 11-30T20:30 | +7.90% | +7.56% | -1.03% | -0.57% | 0.99× | 11% | +2.01% |
| bitway | 12-02T02:43 | +6.67% | -5.11% | -1.80% | -0.73% | 0.94× | 70% | +12.35% |
| cardano | 11-30T20:00 | +5.84% | +3.96% | -0.74% | -0.18% | 1.00× | 22% | +1.82% |

### Does it hold asset by asset, or is it one coin?

The pooled lift above can be produced by a single asset. Re-testing inside each asset (≥150 cycles each, 23 assets available):

| feature | assets tested | assets where it lifted | median lift | median top-quintile hit | best / worst asset |
|---|---:|---:|---:|---:|---|
| 1h momentum | 22 | 14 | +0.25% | 14.5% | binancecoin +1.87% / zcash -2.69% |
| 6h momentum | 22 | 15 | +0.36% | 3.2% | bitcoin +3.44% / zcash -5.48% |
| 24h momentum | 22 | 15 | +0.81% | 0.0% | bitway +3.42% / zcash -8.40% |
| volume vs its 6h median | 22 | 18 | +0.90% | 12.3% | zcash +4.66% / bitway -3.26% |
| volume 3h trend | 22 | 18 | +1.15% | 10.6% | zcash +3.78% / xrp -3.44% |
| drawdown from 24h high | 22 | 12 | +0.46% | 0.0% | bitcoin +3.12% / bitway -6.99% |
| position in 24h range | 22 | 13 | +0.47% | 0.0% | binance-coin +3.12% / zcash -7.30% |
| 24h strength vs BTC | 22 | 11 | +0.03% | 9.6% | solana +3.05% / zcash -7.19% |
| rank improvement (24h) | 22 | 8 | +0.00% | 10.1% | bitway +4.17% / monero -1.20% |

**2 feature(s) lifted in at least three quarters of the tested assets:** volume vs its 6h median, volume 3h trend. That is the closest thing here to a general signal; everything else is asset-specific.

### Winner episodes (every entry that cleared +8% in 24 h)

**6** distinct episodes, collapsed from **659** qualifying cycles (one observation per asset per 12 h). Cycles above the line, by asset: zcash 499 · near 120 · bitway 40. A long list for one asset means that asset's rally, not a market-wide pattern.

| asset | at | fwd 24h | 1h mom | 6h mom | 24h mom | vol×6h | range pos | dd from high | vs BTC |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| zcash | 12-03T10:30 | +30.53% | +0.31% | -7.20% | -9.71% | 1.19× | 13% | -11.00% | +0.57% |
| zcash | 12-02T22:29 | +24.70% | -0.94% | -0.61% | -6.69% | 1.00× | 10% | -6.69% | -5.16% |
| bitway | 12-02T09:38 | +14.99% | -1.03% | -4.29% | +10.01% | 0.72× | 48% | -9.15% | +12.31% |
| zcash | 11-30T19:39 | +14.38% | -1.07% | -0.52% | +0.93% | 0.99× | 62% | -3.32% | +4.78% |
| near | 12-02T15:36 | +13.27% | -0.32% | +0.32% | -3.74% | 0.96× | 11% | -7.49% | -1.25% |
| near | 11-30T18:39 | +12.50% | -0.67% | -0.34% | -1.33% | 0.91× | 57% | -1.99% | +2.40% |

What the episodes agree on is the only empirical answer this window can give to "what state came before a winner": read the columns, not a single row.

**How to read this honestly:** this is one 5-day window, in-sample, on large-cap major
coins. It measures association, not causation, and it is far too short and far too
large-cap to describe a memecoin 10x. It tells you which *observable* states leaned
positive in this window — not what happens next.

## 4. Live board (scored on the measured weights)

| asset | price | 1h | 24h | vol×6h | 24h range pos | vs BTC 24h | score |
|---|---:|---:|---:|---:|---:|---:|---:|
| zcash | $940.10 | +4.57% | +30.53% | 0.99× | 87% | +34.20% | 0.59 |
| bitway | $2.47 | +1.50% | -0.43% | 1.00× | 81% | +4.26% | 0.58 |
| hyperliquid | $63.39 | +2.15% | +4.60% | 2.40× | 67% | +8.27% | 0.52 |
| bitcoin-cash | $202.16 | +2.02% | +2.02% | 0.99× | 54% | +5.69% | 0.52 |
| whitebit | $52.95 | +1.26% | -2.42% | 1.01× | 31% | +1.24% | 0.50 |
| ethereum | $1.6k | +2.09% | +3.17% | 1.28× | 55% | +6.83% | 0.50 |
| chainlink | $8.55 | +1.23% | +1.73% | 1.05× | 60% | +5.39% | 0.50 |
| litecoin | $39.62 | +0.97% | -0.05% | 0.96× | 46% | +3.62% | 0.48 |
| solana | $67.97 | +1.41% | +3.81% | 1.34× | 66% | +7.48% | 0.48 |
| dogecoin | $0.06 | +1.27% | +2.39% | 1.07× | 63% | +6.06% | 0.45 |
| cardano | $0.14 | +0.90% | +1.80% | 1.21× | 61% | +5.47% | 0.45 |
| tron | $0.28 | -0.04% | -2.35% | 0.98× | 29% | +1.31% | 0.43 |


**Holder concentration (measured, source `rugcheck`, 2026-12-04 10:28Z):** top-1 **75.33%** (owner `Gs5FHwYLrDBmCmiv5VhBLCvyiBmBYfcPedZDqR88GYeX`), top-10 **84.56%**; excluding 2 market/LP account(s): top-1 **75.33%**, top-10 **81.34%**.

**KIMCHI now:** $0.0008846 (24 h -4.16%), cadence `automated`, buys/sells 0.68, 24 h liquidity -0.61%, tx burst 5.4× → score **0.40**.

## 5. What we cannot compare yet (the real gap)

- Only KIMCHI has a long sentinel series, so a memecoin winner path can only be compared with major coins — which move differently. The candidate recorder (section 6) now writes that history *before* a token moves, but only from the day it started: the comparison becomes possible as those tokens accumulate hours, not retroactively.
- The KIMCHI series starts after its peak, so his winning leg was never recorded. The recorder captures pre-move state for watched tokens; KIMCHI's own run-up stays unrecoverable.
- Holder concentration is null in all 4111 recorded snapshots: the free Solana RPC no longer serves getTokenLargestAccounts (per-method 429 on mainnet-beta; the other public endpoints now require paid keys). The sentinel now reads rugcheck.xyz with the RPC kept as a fallback, so the field fills from its next restart — the recorded window stays null and nothing is back-filled.
- The coin board stores price, 24 h change, volume and rank only — no buys/sells, no liquidity, no cadence. Those token-level features cannot be backtested against the board.
- Five days of data is one regime. Nothing here supports a claim about the next cycle.

## 6. Watched paths — recorded before the move

- Recorder history: **96** observations over **24** tokens, 2026-12-04T10:29 → 2026-12-04T10:31 (0 h)
- Segmentable now: **0** token(s); still recording (< 3 observations or < 30 min of span): **24**

Nothing has enough history to cut a leg yet. This section fills itself as the recorder runs —
the point of it is that the state arrives *before* the move, which KIMCHI's own series never had.

---
Generated by `scripts/winner-paths.cjs` on 2026-12-04T10:32:56.977Z. Read-only; no bot data written.
