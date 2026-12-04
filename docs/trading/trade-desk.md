# Trade desk — buy/sell/trade signals to Telegram

`server/src/tradeAlerts.js`, started on the listen path of `server/src/index.js`, one pass every
5 minutes (`HK_TRADE_ALERTS=off` disables it).

It answers the operator's ask: *know when to buy, sell or trade, at the right times, always* —
across the three surfaces we already track:

| Surface | Source (read-only) | What it covers |
| --- | --- | --- |
| Majors | `server/data/kimchi-bot/coins/snapshots.jsonl` (coinBots, 180 s) | every coin the tracker records, 28 live on 2026-12-04 |
| KIMCHI + memecoins | `server/data/kimchi-bot/snapshots.jsonl` (kimchiBot, 90 s) | KIMCHI, LUCY, QI, FUNNY, GIFTMAS, CBUCKS, … |
| Vegas memecoin winner | `data/winner-watch/snapshots.jsonl` (scripts/winner-watch.cjs, 30 min) | 36 mints ranked, the #1 rankable candidate is watched |

## Why it reads what is already recorded

The platform records a price series every 90 s / 180 s. The desk computes from that series instead
of adding market-data fetches:

- no extra CoinGecko/DexScreener calls, so no contention with the shared-IP rate limit;
- every printed entry, stop and target traces back to a stored sample — the message says
  `20 samples / 4.6h`, so a call can be audited after the fact;
- the desk keeps working when the upstream APIs 429, as long as the trackers are still writing.

## How a verdict is made

Indicators over the window (60 samples majors, 40 tokens): EMA fast/slow and their cross, RSI,
momentum over the window, range position inside the window's low/high, average absolute move per
sample, and a volume spike against the window mean. Under 8 samples it refuses with
`{ ok: false, reason: 'series too short' }` rather than guessing.

Score → action:

| Score | Action |
| --- | --- |
| ≥ 4 | `BUY` |
| 2 … 4 | `BUY-SMALL` |
| −2 … 2 | `HOLD` |
| −4 … −2 | `TRIM` |
| ≤ −4 | `SELL` |

Levels are measured from the asset's own volatility, not a fixed percentage:

```
stopPct   = clamp(2.5 × avgMovePct,  1.5 %,  8 %)
targetPct = clamp(4.0 × avgMovePct,  3.0 %, 20 %)
```

A long gets its stop below entry and its target above; a **SELL** gets the mirror image (stop above,
target below). A `TRIM` carries **no levels at all** — "reduce now" beside a stop invites holding
through it.

### Token risk gates

A token's flow can look perfect and still be untradeable. Hard and soft gates run before the score
is trusted:

- **hard risk** → `AVOID`: liquidity under **$5,000**, or one wallet holding over **50 %**;
- **soft risk** → the buy side is capped at `HOLD`: liquidity under **$20,000**, or one wallet over
  **25 %**;
- **bot-driven flow alone** → `BUY` becomes `BUY-SMALL` (the flow is real, the exit is not).

Both gates state their reason in the message, so "why is this a hold" is never a mystery.

### Freshness — stale data never becomes a call

A series that stopped being written is a memory, not a market. A standby box, a dead tracker or a
restored snapshot would otherwise produce a confident call on hours-old prices, so each source is
gated before a verdict is trusted: majors and tokens over **20 minutes** old, the winner registry over
**3 hours** old. A stale source reports `unknown` with no levels and the age in words
(`the majors series is 3.0 h old — not a live market`), and a stale winner is no longer `rankable`.
`--board` prints `⚠ STALE: majors` on its header when a gate is closed. The gate is inert while the
trackers are writing — it only closes when the data is genuinely old.

## When it speaks

Alert fatigue kills a signal channel, so the desk is deliberately quiet:

- **verdict change** — an alert (`change`);
- **a live call falls back to HOLD** — an exit alert (`exit`);
- **price reaches a recorded stop or target** — `STOP HIT` / `TARGET HIT`, even if the verdict has
  not moved yet;
- **6 hours since a live call was last announced** — one re-confirm (`confirm`);
- **`HOLD` never alerts**;
- **cold start** — one digest of the top 3 live calls, with state seeded silently behind it, so the
  first run cannot fire eight messages at once;
- at most **8 alerts per pass**.

State is written only after a delivery attempt, so a failed send is retried next pass rather than
silently consumed.

## Delivery

`telegramBots.sendTradeSignal(text)` walks `TELEGRAM_BOT_TOKEN_9` (the dedicated desk bot) →
`TELEGRAM_BOT_TOKEN_2` (coder) → `TELEGRAM_BOT_TOKEN_6` (security). The first role with a
`/start`-registered chat wins, and the row records which one carried it. No token or chat id is ever
printed (§9, §23, §31). `TELEGRAM_BOT_TOKEN_9` does not exist yet; the fallback is what delivers
today, and the desk bot takes over the moment that key is added.

## One box speaks

The primary owns the alerts. A failover slot on the standby box boots with `PORT` 3591/3592 and mirrors
this tree, so on a slot the scheduler logs `Trade desk idle on a standby slot` and stays silent — the
route still answers there, nothing is sent. Without that guard the owner would get every call twice,
from two boxes measuring two different data directories. If the primary is down and a pass is wanted,
`scripts/trade-desk.cjs --send` on that box does one, deliberately.

## Operator commands

```
node scripts/trade-desk.cjs --board      # today's calls, no send, no write
node scripts/trade-desk.cjs --digest     # send the online digest now (proves a real chat)
node scripts/trade-desk.cjs --send       # one real pass (delivers what is due)
node scripts/trade-desk.cjs --status     # scheduler, heartbeat, sources
node scripts/trade-desk.cjs --last 20    # recent signal rows, delivered or not
```

`--digest` builds its own bot with `polling: false`, so it can send without a second poller fighting
the live fleet for `getUpdates` (409). Note the installed client, `node-telegram-bot-api` **1.2.0**,
exports named classes (`mod.TelegramBot`), not a bare constructor — the runner accepts both shapes.

## Data it writes

All under `server/data/kimchi-bot/` (git-ignored):

- `signals.jsonl` — append-only, one row per delivered or undelivered signal;
- `signals-state.json` — the last announced verdict per key (this is the dedup memory);
- `signals-heartbeat.json` — last pass, sources, counts.

## Proof

`server/__smoke__/trade-alerts-probe.mjs` — **52/52** checks: indicators on a known series, refusal on
a short/missing series, level direction for long/short/flat, major verdicts (uptrend, downtrend, a
−20 % day blocking a fresh buy, missing series → `unknown`), every token gate, message shape, the
dedup rules (change, quiet, exit, stop, target, 6-hour confirm, winner watch, no duplicate, unrankable
never alerts), and read-only assertions over the live files — no NaN level, no sub-$5k token called a
buy, the board builder is side-effect free.

## Limits, stated

- Signal only. The desk never places an order, moves funds, or touches an exchange key.
- It measures the series it has. A token with under 8 samples is refused, not scored.
- A call is an opinion with a measured stop and target; the operator places the trade.
