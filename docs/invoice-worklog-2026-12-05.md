# haksterai.com — work record, 2026-12-05

Append-only record (§20 / §59 / §60). One project only (§16).

---

## 1. Post-quantum layer for the BTC infrastructure — ADD-ON

**Requested:** "add quantum to our btc infrastructure".

**Files:**
- `server/src/btcQuantum.js` (new) — address exposure audit + FIPS 203/204/205 primitives
- `server/__smoke__/btc-quantum-probe.mjs` (new) — 41 checks
- `scripts/btc-quantum.cjs` (new) — `status|keys|audit|seal|sign|verify`
- `server/src/index.js` — owner-only `GET /api/admin/btc/quantum`, `POST /api/admin/btc/quantum/keys`
- `docs/btc-quantum.md` (new) — what quantum does and does not threaten

**What it does:**
- Audits real receive addresses (invoice ledger + xpub/cursor derivation) and classifies each as
  `critical` / `exposed-empty` / `watch` / `clean` / `unknown`; an unread address is never reported
  as safe. Risk is ECDSA key visibility (spent P2PKH/P2WPKH, any Taproot output, reuse) — not mining.
- Protects with ML-KEM-768 hybrid envelopes (HKDF-SHA256 + AES-256-GCM) and ML-DSA-65 signatures,
  SLH-DSA fallback; native Node 24, no dependencies.
- Keys at `server/data/quantum-keys/` (dir 700, files 600, gitignored); status exposes fingerprints.

**Verified:**
- `node --check` clean on all three files.
- Probe **41/41** — round-trip, tamper rejection (ciphertext / KEM ciphertext / tag / prefix), ML-DSA
  verify + tamper + wrong-key, key file 600 in a 700 dir, no private material in `status()`,
  classification of every level, audit totals, offline audit never "clean", wallet derivation against
  the BIP84 vector, xpub never echoed.
- CLI exercised end to end in a temp dir: seal (mode 600), sign, verify `rc=0`, tampered verify `rc=1`.
- Live audit (read-only): 1 invoice, 0 on-chain addresses — reported honestly as "no receive
  addresses in the ledger yet".
- Committed `1ccc2f8`, secret scan clean, staged by filename. Post-commit push published
  `origin/main = 1ccc2f8`.

**Build:** no widget build (server-side module, not a static site change).

**time_utc:** 2026-12-04T18:17:22Z → 2026-12-04T18:19:25Z
**minutes:** 2
**timeBasis:** first file write (`server/src/btcQuantum.js` mtime) → last verified action (two-box
sync completed, commit `1ccc2f8` on the standby). Earlier read-only inspection and the probe
exercises that preceded the first write carry no machine stamp, so they are not counted — the true
session was longer than the recorded figure.

**Pending:** the live server keeps its running code until its next natural restart (§45): both new
routes are pending, `pending: 8`, `holdReason: live request open`, `cliAttached: true`. The standby
has the tree (Node 24.14.0) but no key files — each box provisions its own unless the owner decides
to copy `server/data/quantum-keys/` across.

**Downtime:** none. **Deletions:** none.

---

## 2026-12-05 — BTC infrastructure: the qubit layer (real quantum simulator)

**time_utc:** 2026-12-04T18:24:21Z → 2026-12-04T18:25:54Z
**minutes:** 2
**timeBasis:** first file write (`scripts/btc-qubit.cjs` mtime) → last verified action (standby
`:3581` answering 403 on both new routes, banks verified equal at 689 entries), spanning commit
`8453ed7`. The design, the IQFT convention hunt and the RNG fix happened inside that window; no
unstamped earlier work is claimed.

**Item:** Added the qubit half of our Bitcoin quantum work — the crypto half already existed.
- `server/src/btcQubit.js` — exact statevector simulator (cap 20 qubits), H/X/Y/Z/S/T/phase, CNOT,
  CZ, SWAP, controlled phase, splitmix32-seeded measurement. Runs **Shor end to end** (H layer →
  modular-exponentiation oracle as a unitary permutation → inverse-QFT gate circuit → measurement →
  continued fractions → gcd): 15→3×5, 21→3×7, 35→5×7, 77→7×11. Runs **Grover** at every bit size
  3–12. Reports a shared factor as `classical-gcd`, and a probabilistic miss as `ok:false` with the
  period and the reason — never a fabricated factor.
- `server/src/btcQubit.js` — secp256k1 resource model: published logical counts (Roetteler et al.
  2017: 2,330 logical qubits, 1.26×10¹¹ Toffoli) with the surface-code factor labelled an
  **assumption**, runtime `null` unless a gate time is supplied. Q-Day readiness folded from the
  measured address audit: EXPOSED / UNMEASURED / WATCH / BASELINE. Stated protection fact: Bitcoin
  mainnet has **no active post-quantum signature scheme** (P2QRH/BIP-360 is a proposal).
- `server/src/index.js` — `GET /api/admin/btc/qubit`, `POST /api/admin/btc/qubit/run`, both
  `requireOwnerForbidden` (403 for anyone not the owner; no public payload names a balance).
- `scripts/btc-qubit.cjs` — operator CLI: `status | model | shor | grover | qday [--offline]`.
- `server/__smoke__/btc-qubit-probe.mjs` — **44/44** pass (Bell, X, H·Z·H, T phase, norm, qubit cap,
  IQFT circuit vs. the ideal unitary at t=2…6, Shor factorisations + honest miss + bounds +
  determinism, Grover across bit sizes, model arithmetic/labels/runtime-null, every Q-Day verdict).
- `docs/btc-qubit.md` — what runs vs. what is only a model.

**Two real defects found by the probe, not assumed:** the first inverse-QFT circuit differed from
the ideal unitary by ~0.4–0.5 (fixed to the convention that matches at 2.36e-16), and xorshift32's
first output for small seeds sat at ≈0.0026 so Grover sampled the distribution tail (fixed by
switching to splitmix32).

**Verified:** probe 44/44; prior quantum-key probe 41/41 still green; `node --check` clean;
post-commit hook pushed `8453ed7` and completed the §41 sync (`banks: both boxes verified equal
(689 entries)`, standby door 200 on `http://10.0.0.210:3581`); standby runs server build
`2026-12-04T18:25:21`, `stale:false`, `pending:0`, and answers **403** (route present, gated) on
both new endpoints.

**Pending:** the primary keeps its running code until its next natural restart (§45) — both new
routes there are pending, `pending: 9`, `holdReason: live request open`, `cliAttached: true`. No
restart was forced.

**Downtime:** none. **Deletions:** none.

---

## 4. Trade desk — Telegram buy/sell/trade signals — ADD-ON

**Requested:** "add bot telegram to know whn to buy sell trade at right times always", on top of the
same round's "always stay sharp on all top trading coins and moves always tracking kim chi and the
las vegas memcoin winner".

**Files:**
- `server/src/tradeAlerts.js` (new) — the desk: indicators (EMA cross, RSI, momentum, range position,
  average move, volume spike) over the series this platform already records; verdicts
  BUY / BUY-SMALL / HOLD / TRIM / SELL / AVOID / WATCH with measured entry-stop-target and R:R; token
  risk gates (liq < $5k or one wallet > 50 % → AVOID, < $20k or > 25 % → buy side capped at HOLD,
  bot flow alone → BUY-SMALL); **freshness gates** (majors/tokens > 20 min, winner registry > 3 h →
  `unknown` with no levels, age named in words); alert only on verdict change, exit, STOP HIT,
  TARGET HIT or a 6-hour re-confirm; HOLD never alerts; cold start sends one digest and seeds silently;
  max 8 alerts per pass; state written only after a delivery attempt.
- `server/src/telegramBots.js` — added `TELEGRAM_BOT_TOKEN_9` ("trade signals") to the fleet **without
  removing any bot** (§55) and `sendTradeSignal`, which walks 9 → 2 → 6 and reports the role that
  carried it. Token or chat id is never printed.
- `server/src/index.js` — starts the desk on the listen path (5-min pass, `HK_TRADE_ALERTS=off`
  disables) and serves `GET /api/admin/trade-signals` behind `requireOwnerForbidden`.
- `scripts/trade-desk.cjs` (new) — `--board | --digest | --send | --status | --last N`; builds its own
  bot with `polling: false` so a send can be proven without a second poller fighting the fleet.
- `server/__smoke__/trade-alerts-probe.mjs` (new) — **56/56** checks.
- `docs/trading/trade-desk.md` (new) — what it measures, the gates, when it speaks, delivery, limits.

**Real delivery proven, not assumed:** `node scripts/trade-desk.cjs --digest` →
`digest delivered via TELEGRAM_BOT_TOKEN_2 to 1 chat(s)`. The first attempt failed
(`TelegramBot is not a constructor`) because the installed client is `node-telegram-bot-api`
**1.2.0**, which exports named classes; the runner now accepts both shapes. The live-data pass that
seeded 26 calls wrote `delivered:false` for the digest row, so that failure is on the record rather
than tidied away.

**Verified:** probe **56/56**; `--board` reads 639 major cycles / 1,833 token rows / 36 memecoin mints;
0 of 28 majors and 0 of 6 tokens downgraded at 116 s snapshot age (the freshness gate is inert while
the trackers write); `node --check` clean on all five files; `secret-scan --staged` clean; post-commit
hook pushed `78ad923` then `00b4353` and completed the §41 sync (`commit 78ad923: synced — standby door
answered 200 on http://10.0.0.210:3581`, active slot 3591); standby `/api/version` now reads server
build `2026-12-04T19:00:00`, `stale:false`, `pending:0`.

**Time:** 3 minutes, basis `2026-12-05T03:43:13+08:45` (probe file birth) →
`2026-12-05T03:45:54+08:45` (commit `00b4353`). The module's earlier authoring window is **not**
claimed: those files were rewritten at 03:43, so their birth stamps postdate that work and no honest
earlier stamp survives in this session.

**Pending:** the primary keeps its running code until its next natural restart (§45) — the scheduler and
`/api/admin/trade-signals` are pending there (`pending: 11`,
`holdReason: live request open`, `cliAttached: true` at the last reading). No restart was forced.

**Downtime:** none. **Deletions:** none (§55 — one bot added, none removed).

**Added in the same session (2026-12-05T03:47Z):** the standby slot no longer speaks. A failover slot
boots with `PORT` 3591/3592 and mirrors this tree, so without a guard the owner would receive every
call twice from two boxes measuring different data directories. On a slot the scheduler logs
`Trade desk idle on a standby slot — the primary owns the alerts`; the route still answers and
`scripts/trade-desk.cjs --send` remains available by hand if the primary is down. Proven on the
standby box: `GET :3581/api/admin/trade-signals` → **403** (route present, owner-gated), while the
primary's own process still shows the desk pending its natural restart.

---

## 5. Trading platform — contract safety before a position — ADD-ON

**Requested:** "yes build full trading platform to haksterai.com kim chi bots etc".

**What was already there (probed, not rebuilt):** the signal desk, the 14-venue price layer
(`scripts/venues.cjs`), paper and live execution lanes, the memecoin terminal, the Kimchi bot watcher,
the client portfolio, three admin pages and the public tracker all answered. Rewriting them would have
been a setback (§47.2), so the work went to the one thing the platform could not do.

**The gap:** nothing read the token contract. A memecoin's chart says nothing about whether the contract
will let you sell — a live mint authority, a freeze authority, a honeypot, pausable transfers, a sell tax
or an unlocked pool all take the money and keep it. Price was the only input.

**Files:**
- `server/src/tokenSafety.js` (new) — PURE `assess()` over normalised source data, plus a cached network
  `check()`. Keyless sources only: GoPlus and rugcheck (§9 — no credential to leak).
- `server/__smoke__/token-safety-probe.mjs` (new) — 59 fixture checks, no network.
- `server/src/memecoins.js` — a watch records a verdict; opening a position is refused on a blocking
  risk unless the caller sends `forceRisk`, and the override is written onto the row. Owner route
  `GET /api/admin/memecoins/safety`, deliberately outside `whenEnabled` so it answers with the desk off.
- `server/src/kimchiBot.js` — the same verdict beside a watched token, fired fire-and-forget so a watch
  never waits on a source.
- `src/pages/admin/memecoins.astro` — safety panel under the price panel (verdict, every blocker and
  warning, score, which sources answered) and a confirm before a position is forced past a blocker;
  plus a 7 px verdict dot on each watchlist chip, with the panel's own wording via one `verdictLabel()`.

**Three false positives were found by running it live, and fixed — a false "danger" blocks a real trade:**
- **USDC (Solana) read DANGER on `no-liquidity`.** rugcheck answers `markets: null`, liquidity 0 and
  holders 0 for a mint it does not index. Zero coverage is now "unmeasured" (a warning), never
  "no liquidity" — and an unindexed token can not read `safe`.
- **VIRTUAL (Base) read DANGER on `hidden-owner` and `owner-change-balance`** while `owner_address` is
  `0x000…0`. Capability in a renounced contract has no holder; both drop to warnings only when the
  owner slot is provably empty, and stay blockers under a live owner.
- **TOSHI (Base) read DANGER on `lp-not-locked`** because GoPlus reports Uniswap-V3 LP as unlocked — the
  position is an NFT. LP lock is a warning, never a blocker.

**Verification (readings, not assumptions):**
- `node server/__smoke__/token-safety-probe.mjs` → **59 passed**, 0 failed.
- Live reads: BONK caution 80 · JUP caution 80 · BRETT caution 90 · VIRTUAL caution 60 · USDC danger 0
  (mint + freeze authority live — true, and correctly refused).
- The panel and the chip measured against the **shipped** CSS at 360×640, 390×844, 414×896, 1440×900 and
  1920×1080: 0 px horizontal overflow, every chip inside the viewport, 20 px gutter at phone widths, the
  dot 7×7 in all four colours.
- The built page is served: `GET /api/admin/page/memecoins` → **200** carrying `verdictLabel` and the
  current CSS hash; `/admin/memecoins/` → **200** (gate shell); `https://haksterai.com/admin/memecoins/`
  → **200**.
- Builds shipped through the widget (§27): the panel under the earlier label, the chip as
  `2026-12-05T00:36:46.261Z`.

**A fumble, reported plainly (§50.4):** the waiter I armed to apply the server update gated on
`holdReason != "live request open"`, which is not the same question — `holdReason` reads
`"CLI session attached"` while a TUI has polled in the last 25 s, and `applyNow()` does not re-check
idle. It would have bounced the process under the attached CLI nine seconds after the turn closed
(§45.2). Found before it fired, the waiter was stopped, and the gate was rewritten to the server's own
`idle` with a last-check cancel immediately before the POST (`f4d0076`).

**Pending (§13, §45):** `/api/admin/memecoins/safety`, the position refusal and the Kimchi safety field
are **not live yet** — the running process predates them and the route answers **404**. Nothing was
restarted. The server's own ticker (`startAutoApply`, in the tree since 2026-11-17) lands the new code in
the first genuinely idle window — 60 s quiet, no CLI attached, 25 s since the last CLI poll — so it
applies without a hand-run restart. Until then the panel says so rather than showing an unearned
all-clear.

**Time:** 49 minutes, basis `2026-12-05T00:34:08Z` (`tokenSafety.js` birth) → `2026-12-05T01:23:12Z`
(commit `f4d0076`). The module's earlier authoring window is **not** claimed: the file was rewritten at
00:34, so no honest earlier stamp survives.

**Downtime:** none. **Restarts:** none. **Deletions:** none (§55 — no bot touched).
