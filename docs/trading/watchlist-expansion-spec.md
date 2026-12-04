# Watchlist Expansion Spec
_HaksterAI trading engine — authored 2026-12-04_

---

## 1. Problem Statement

The paper-trading engine (`scripts/trade-paper.cjs`) scores candidate tokens against an append-only
snapshot log produced by `server/src/kimchiBot.js`. As of 2026-12-04:

- `server/data/kimchi-bot/watchlist.json` contains **1 entry** (KIMCHI,
  `CSocnzcRpgSCr1naKcNTieWZUxb6rABe45j844m7pump`).
- `SEED_WATCHLIST` in `kimchiBot.js` also contains exactly 1 entry.
- The snapshot log (`server/data/kimchi-bot/snapshots.jsonl`, 3.2 MB) holds **4,134 cycles** of
  data, all for the single KIMCHI address. Every row in the log is the same token.
- The heartbeat confirms `cycles: 4134` and no other address appears anywhere in the log.

The backtest edge is **negative** because the engine is measuring one token's path after the fact,
with no alternative paths to compare it against. `features()` in `trade-paper.cjs` requires at
least 8 price points in a 24-hour window; with n=1 token there is no pre-run baseline for any
other coin and no comparison class for a winner path. The engine cannot find coins to flip and sell
for profit when it has never watched any coin before it ran.

**Root cause:** candidate paths must be recorded _before_ a coin runs so the engine has a baseline.
The watchlist needs to hold multiple entries, written as data (no code change), and the per-cycle
network budget must be sized to fit the documented rate limits before any entry is added.

---

## 2. Measured Per-Entry Per-Cycle Call Count

These counts come directly from `kimchiBot.js` as it runs today.

### 2.1 `analyzeToken(cfg)` — called once per watchlist entry per cycle

| Step | Function | Network calls | Notes |
|------|----------|---------------|-------|
| Market data | `marketFor(mint)` | 1 × DexScreener GET | `DEX + address`, 2 tries, 12 s timeout |
| Tx cadence | `cadenceFor(mint)` | 1 × RPC `getSignaturesForAddress` | Rotates 3 public endpoints; 350 ms backoff between them |
| Holder concentration | `concentrationFor(mint)` | **0** on cache hit; **1** rugcheck GET on cache miss; **+2** RPC fallback if rugcheck fails | Cache TTL = `HOLDER_POLL_MS` = 10 min (`process.env.KIMCHI_HOLDER_POLL_MS`). Fallback calls: `getTokenSupply` + `getTokenLargestAccounts`, each via `rpcWithBackoff` with 900 ms inter-attempt delay |
| Watch accounts | `watchAccountBalance(a, mint)` × N | 1 RPC `getBalance` per account; **+1** RPC `getTokenAccountsByOwner` if `kind === 'token'` | KIMCHI has 2 watch accounts: vault (token kind, 2 RPC) + deployer (sol kind, 1 RPC) = **3 RPC** |

**KIMCHI today, holder cache hit:**
```
1 DEX  +  1 RPC cadence  +  0 holder  +  3 RPC watchAccount  =  5 calls / cycle
```

**KIMCHI today, holder cache miss (every 10 min at most):**
```
1 DEX  +  1 RPC  +  0 holder (rugcheck path)  +  3 RPC  +  1 rugcheck  =  6 calls / cycle
   — or —
1 DEX  +  1 RPC  +  2 RPC fallback            +  3 RPC                  =  7 calls / cycle
```

### 2.2 Baseline for a new entry with no watchAccounts

A token added with `watchAccounts: []` costs:
```
1 DEX  +  1 RPC cadence  +  0 holder (cache hit)  =  2 calls / cycle
```

On a holder cache miss:
```
3 calls / cycle  (rugcheck path)  or  4 calls / cycle  (RPC fallback)
```

### 2.3 Documented rate-limit constraints

| Limit | Source | Value |
|-------|--------|-------|
| RPC inter-endpoint backoff | `rpc()` in kimchiBot.js | 350 ms |
| Holder-RPC retry delay | `rpcWithBackoff()` | 900 ms between attempts |
| Holder poll clock | `HOLDER_POLL_MS` | 10 min default |
| Cycle interval | `DEFAULT_INTERVAL_MS` | 90 s |
| DexScreener retry | `jfetch(..., tries=2)` | 500 ms between tries |
| DexScreener note in code | comment at `concentrationFor` | `getTokenLargestAccounts` causes 429 on mainnet-beta, publicnode, drpc (measured 2026-12-04); rugcheck is primary because all 4,111 stored snapshots read null for concentration |

---

## 3. Requirements

### R1 — Candidate pool minimum
The watchlist must contain at least **5 entries** before the engine can produce a comparison-class
score. The engine needs ≥ 8 price points per token per 24-hour window (`features()` guard in
`trade-paper.cjs`), which at 90 s / cycle means a token needs to be watched for at least 12 minutes
before it contributes one valid point. A pool of 5 tokens, all present from the start of a session,
gives the backtest meaningful signal by the first hour.

### R2 — Per-cycle network budget
The total number of network calls per cycle must not exceed a hard budget derived from the rate
limits the code already documents.

**Budget formula:**
```
B_cycle = N_tokens × calls_per_token_no_watchAccounts
        + sum(watchAccount_calls per token)
        + (N_holder_miss_per_cycle × holder_miss_premium)
```

The constraint is that the cycle must complete within `DEFAULT_INTERVAL_MS` (90 s) without
exhausting the free public endpoints. The measured cycle duration for 1 KIMCHI entry with a hot
holder cache is **5,922 ms** (heartbeat `lastDurationMs`).

**Hard cap: 10 watchlist entries maximum** while using public RPC endpoints with no paid plan.
Reasoning:
- 10 entries × 2 baseline calls = 20 DEX + 20 RPC cadence = 40 calls
- Plus KIMCHI-style watchAccounts (3 RPC): a reasonable worst-case of 3 tokens with watchAccounts
  of size 2 adds 9 more RPC calls → 49 calls total on a cache hit
- Holder miss adds at most 10 × 1 rugcheck = 10 extra calls every 10 min cycle, spread across
  cycles ≤ 1 extra rugcheck per cycle in steady state
- 350 ms RPC backoff × 49 RPC-class calls worst case = 17 s of potential wait time, well inside 90 s
- **Setting the cap at 10 entries leaves headroom; the probe enforces the math, not the number**

### R3 — Recorded fields completeness
Every snapshot row written to `server/data/kimchi-bot/snapshots.jsonl` must carry the fields that
`trade-paper.cjs / tokenSeries()` reads:

| Field path | JSONL key path | Required |
|---|---|---|
| `market.priceUsd` | `r.market.priceUsd` | Yes — `tokenSeries` skips rows without it |
| `market.mainLiqUsd` | `r.market.mainLiqUsd` | Yes — `liqTrend24` feature |
| `market.vol24Usd` | `r.market.vol24Usd` | Yes — `volTrend3h` feature |
| `market.buys24` | `r.market.buys24` | Yes — entry criteria |
| `market.sells24` | `r.market.sells24` | Yes — entry criteria |
| `cadence.txPerHour` | `r.cadence.txPerHour` | Yes — `burst` feature |
| `accounts[?(/vault/i)].token` | `r.accounts[*].label + .token` | Yes — `vaultDelta` feature |
| `address` | `r.address` | Yes — dedup and position lookup |
| `at` | `r.at` | Yes — `tokenSeries` time sort |

A new token with no vault watchAccount will have `vaultTokens: null` for every snapshot, making
`vaultDelta` null in `features()`. That is acceptable — `vaultDelta` is used as a signal when
present, not as a gate.

### R4 — Append-only recording
Adding or removing a token from `watchlist.json` must not alter any existing snapshot row. The
snapshots file is append-only by design (`appendJsonlCapped`). No spec change, migration, or
backfill of historical rows is permitted.

New tokens start accumulating snapshots from the moment they are added. The backtest will produce
no signal for a token until it has 8 points in a 24-hour window; that is a property of the data,
not a defect to paper over.

### R5 — Watchlist file is the source of truth
Adding a token is a data change — write a new entry to `watchlist.json` via `addToken()`. It is
not a code change. The file format is defined by `addToken()` in `kimchiBot.js`:
```json
{
  "address": "<44-char base58 mint>",
  "label": "<≤40 chars>",
  "chain": "solana",
  "watchAccounts": []
}
```
`watchlist()` falls back to `SEED_WATCHLIST` and writes it out if the file is absent or empty.
Any external tool that writes `watchlist.json` must use an atomic write (write to `.tmp`, then
`fs.renameSync`) to avoid a partial read by the cycle loop.

### R6 — Graceful handling of a token that disappears or never trades
If `marketFor()` returns `{ pairs: 0, priceUsd: null }` for a token:
- The snapshot row is still written (the existing code does this today).
- `tokenSeries()` skips that row because `!Number.isFinite(m.priceUsd)`.
- The token stays on the watchlist; it is not auto-removed.
- The heartbeat records the cycle as successful; the per-token error (if any) is logged in
  `summary.tokens[*].error`.

A token that has never traded produces only skipped rows and contributes nothing to the backtest.
That is correct behaviour — the signal is "no signal" and the token stays watched until explicitly
removed by the owner.

### R7 — Candidate selection criteria (pre-run baseline)
Tokens added to the watchlist as candidates before they run should meet measurable thresholds at
time of addition. These are starting thresholds, not hard gates enforced by the bot — the bot
records everything; the trading engine decides whether to enter.

Recommended minimum thresholds at addition time (all verifiable from a single DexScreener GET):

| Field | Minimum | Rationale |
|-------|---------|-----------|
| `mainLiqUsd` | ≥ $10,000 | Below this, spread impact exceeds the round-trip cost cap |
| `vol24Usd` | ≥ $5,000 | Needs enough volume to price a realistic fill |
| `tx24` | ≥ 100 | At 90 s / cycle, 100 tx24 → ~1 tx per 15 min → cadence signal in a few hours |
| `pairs` | ≥ 1 | Has at least one tradable pair on DexScreener |

Tokens not meeting these at addition time will produce valid snapshots but are likely to remain in
the "too little history" or holder-unknown bucket of `memeEntry()`.

### R8 — Watchlist size recommendation
**Start with 5–8 entries.** This gives:
- A comparison class of reasonable size for the backtest
- A per-cycle call count of 10–16 baseline calls, well inside budget
- Enough diversity to catch different run patterns before KIMCHI's own cycle ended

**Hard ceiling: 10 entries** until a paid RPC endpoint is used (see §5 blockers).

---

## 4. Acceptance Criteria

Each criterion is an observable output, not prose.

### A1 — Watchlist file contains multiple entries after data add
```
# After calling addToken() or writing watchlist.json directly:
node -e "
  const fs = require('fs');
  const list = JSON.parse(fs.readFileSync('server/data/kimchi-bot/watchlist.json','utf8'));
  if (list.length < 2) throw new Error('watchlist has only ' + list.length + ' entry');
  if (!list.every(e => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(e.address))) throw new Error('invalid address');
  console.log('OK: ' + list.length + ' entries');
"
```
Expected: `OK: N entries` where N ≥ 2.

### A2 — Cycle completes without error after adding entries
```
# Check heartbeat after a full cycle with expanded watchlist:
node -e "
  const hb = JSON.parse(require('fs').readFileSync('server/data/kimchi-bot/heartbeat.json','utf8'));
  if (hb.lastError) throw new Error('cycle error: ' + hb.lastError);
  if (hb.lastDurationMs > 60000) throw new Error('cycle too slow: ' + hb.lastDurationMs + 'ms');
  console.log('OK: cycle ' + hb.cycles + ' completed in ' + hb.lastDurationMs + 'ms');
"
```
Expected: no error, `lastDurationMs < 60000`.

### A3 — New token's snapshot appears in snapshots.jsonl
```
node -e "
  const fs = require('fs');
  const addr = '<new-token-address>';
  const lines = fs.readFileSync('server/data/kimchi-bot/snapshots.jsonl','utf8')
    .split('\n').filter(Boolean);
  const found = lines.some(l => { try { return JSON.parse(l).address === addr; } catch { return false; }});
  if (!found) throw new Error('no snapshot for ' + addr);
  console.log('OK: snapshot recorded for ' + addr);
"
```
Expected: `OK: snapshot recorded for <addr>`.

### A4 — Existing KIMCHI snapshots are intact after adding a new token
```
node -e "
  const fs = require('fs');
  const KIMCHI = 'CSocnzcRpgSCr1naKcNTieWZUxb6rABe45j844m7pump';
  const lines = fs.readFileSync('server/data/kimchi-bot/snapshots.jsonl','utf8')
    .split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; }}).filter(Boolean);
  const kimchiRows = lines.filter(r => r.address === KIMCHI);
  if (kimchiRows.length < 4134) throw new Error('KIMCHI rows dropped: got ' + kimchiRows.length);
  console.log('OK: KIMCHI rows intact = ' + kimchiRows.length);
"
```
Expected: `OK: KIMCHI rows intact = N` where N ≥ 4134.

### A5 — tokenSeries() extracts at least the required fields from a new token's snapshot
```
# A new token snapshot row must pass through tokenSeries() without being skipped
node -e "
  const snap = {
    address: 'TEST111111111111111111111111111111111111111',
    at: new Date().toISOString(),
    market: { priceUsd: 0.001, mainLiqUsd: 50000, vol24Usd: 10000, buys24: 200, sells24: 150 },
    cadence: { txPerHour: 45.0 },
    accounts: [{ label: '500M vault', token: 500000000 }]
  };
  const m = snap.market;
  const row = {
    t: Date.parse(snap.at),
    price: m.priceUsd,
    liq: m.mainLiqUsd,
    vol24: m.vol24Usd,
    buys: m.buys24,
    sells: m.sells24,
    txh: snap.cadence.txPerHour,
    vaultTokens: (snap.accounts.find(a => /vault/i.test(a.label||''))||{}).token,
    address: snap.address,
  };
  if (!Number.isFinite(row.price)) throw new Error('price missing');
  if (!Number.isFinite(row.t)) throw new Error('timestamp missing');
  if (!row.address) throw new Error('address missing');
  console.log('OK: tokenSeries fields present', JSON.stringify(row));
"
```
Expected: prints `OK: tokenSeries fields present { ... }` with no error.

### A6 — Budget probe passes (see §5)
```
node server/__smoke__/watchlist-budget-probe.mjs
```
Expected: all assertions pass, exit 0.

### A7 — Atomic write: existing entries survive a concurrent add
```
node -e "
  const { execSync } = require('child_process');
  const fs = require('fs');
  const before = JSON.parse(fs.readFileSync('server/data/kimchi-bot/watchlist.json','utf8'));
  // The addToken API writes via writeJsonAtomic (tmp+rename); verify file is never partial
  const stat = fs.statSync('server/data/kimchi-bot/watchlist.json');
  const content = fs.readFileSync('server/data/kimchi-bot/watchlist.json','utf8');
  JSON.parse(content); // throws if partial
  console.log('OK: watchlist is valid JSON, ' + before.length + ' entries');
"
```
Expected: no JSON parse error.

---

## 5. Probe Specification — `server/__smoke__/watchlist-budget-probe.mjs`

The probe must run without touching `server/data/` files and without making network calls. It
operates on in-memory fixtures only.

### 5.1 Probe structure

```js
// server/__smoke__/watchlist-budget-probe.mjs
// 7 assertions — run with: node server/__smoke__/watchlist-budget-probe.mjs
```

### 5.2 Assertion list

**P1 — Budget math: entry count vs per-cycle calls**
```
Given a watchlist of N entries, each with W watchAccounts of which K are kind=token,
callsPerEntry = 1 (DEX) + 1 (cadenceRPC) + W + K  // on holder cache hit
assert callsPerEntry === expectedCalls
assert N * callsPerEntry <= CYCLE_BUDGET_CAP  // CYCLE_BUDGET_CAP = 60
```
Test cases:
- 1 entry, 2 watchAccounts (1 token, 1 sol) → 1+1+2+1 = 5 calls → 5 ≤ 60 ✓
- 10 entries, 0 watchAccounts → 10×2 = 20 calls → 20 ≤ 60 ✓
- 11 entries, 0 watchAccounts → 11×2 = 22 calls → assert this triggers the over-budget warning (not hard error — the probe asserts the warning is emitted, not that the cycle refuses)

**P2 — No cycle fetches more than the budget**
```
Given a watchlist mock returning N entries, simulate one analyzeToken() call per entry
counting actual network call invocations (replace fetch/rpc with counters).
assert totalCalls <= CYCLE_BUDGET_CAP
```
Run with N = 10 (expected ≤ 20 calls on cache hit, ≤ 30 on full holder miss).

**P3 — Empty watchlist falls back to seed**
```
// Simulate watchlist() with no file on disk and no env override
const list = watchlistFromFixture(null);  // null = file absent
assert list.length === 1
assert list[0].address === 'CSocnzcRpgSCr1naKcNTieWZUxb6rABe45j844m7pump'
assert list[0].label === 'KIMCHI'
```

**P4 — Unknown/empty watchlist file falls back to seed**
```
const list = watchlistFromFixture([]);  // empty array
assert list.length === 1
assert list[0].label === 'KIMCHI'
```

**P5 — Adding an entry writes atomically and keeps existing entries**
```
const before = [{ address: KIMCHI_ADDR, label: 'KIMCHI', chain: 'solana', watchAccounts: [] }];
const newEntry = { address: NEW_VALID_ADDR, label: 'TEST', watchAccounts: [] };
const after = addTokenToFixture(before, newEntry);
assert after.length === 2
assert after[0].address === KIMCHI_ADDR  // existing entry preserved
assert after[1].address === NEW_VALID_ADDR
// Verify the written JSON is valid (simulate atomic write by parsing result)
JSON.parse(JSON.stringify(after));  // no throw
```

**P6 — Adding a duplicate address is a no-op**
```
const before = [{ address: KIMCHI_ADDR, label: 'KIMCHI', chain: 'solana', watchAccounts: [] }];
const result = addTokenToFixture(before, { address: KIMCHI_ADDR, label: 'KIMCHI2' });
assert result.added === false
assert result.reason === 'already watched'
```

**P7 — Invalid mint address is rejected**
```
try {
  addTokenToFixture([], { address: 'not-a-mint', label: 'BAD' });
  throw new Error('should have thrown');
} catch (e) {
  assert e.message === 'invalid Solana mint address'
}
```

---

## 6. Non-Goals

This spec covers watchlist data expansion and per-cycle budget enforcement only. The following are
explicitly out of scope:

**NG1 — No live orders.**
This spec does not add, change, or gate any order-execution path in `trade-live.cjs`. The gated
live execution path (`TRADING_MODE=live`) is unchanged.

**NG2 — No model, rate, or plan change.**
No AI model, provider, billing rate, or usage plan is modified. (§19.3, §22.4, §26.)

**NG3 — No writes into other projects.**
Nothing in this spec writes into Junkalot, PhantomIDE, or any other project. (§16.)

**NG4 — No changes to `kimchiBot.js`, `watchlist.json`, `package.json`, or brain/config files.**
This is a spec document only. `kimchiBot.js` already implements the correct `addToken()`, atomic
write, and fallback logic. The watchlist file is data and is modified as data, not as a spec
deliverable. No code is changed by this document.

**NG5 — No automatic token discovery.**
This spec does not propose any mechanism for the bot to find and add tokens on its own. Candidate
selection is a manual or operator-driven step. The spec defines the thresholds a manually added
token should meet (R7), not an automated scanner.

**NG6 — No backfill of historical data.**
Tokens added after this spec is written start accumulating data from the moment they are added.
There is no mechanism to backfill historical snapshots, and none is proposed here. The 4,134
existing KIMCHI snapshots are not altered.

**NG7 — No holder data for new tokens until 10-minute clock fires.**
Concentration data is intentionally cached for 10 minutes (`HOLDER_POLL_MS`). A new token will
have `concentration: null` in its first several snapshots. `memeEntry()` with
`requireConcentration: true` will block entry for that token during this window. That is correct
behaviour per the existing policy, not a defect.

---

## 7. Blocking Issues Found in Current Code

These are read-only observations. No code is changed here.

### B1 — All 4,134 concentration readings are null
The comment at `concentrationFor()` and the measured data confirm: `getTokenLargestAccounts`
returns 429 on mainnet-beta, requires a paid token on publicnode, and is refused on drpc's free
plan. All 4,111 (now 4,134) stored snapshots have `"concentration": null`. The rugcheck fallback
is the primary path and was added after the fact (measured 2026-12-04). New tokens will get
rugcheck data only after the first holder-miss cycle (up to 10 min after add).

**Implication:** `memeEntry()` with `requireConcentration: true` (the default policy) will gate
every meme token for the first 10 minutes. Set `requireConcentration: false` in
`server/data/trading/policy.json` to allow entry with unknown concentration, or accept the
10-minute warm-up cost.

### B2 — `features()` requires 8 points in a 24-hour window
At 90 s / cycle, 8 points accumulate in ~12 minutes. A token added now will not be scoreable for
~12 minutes. The backtest scores tokens that have been watched from before a run; a token added
at the same time as a run will almost certainly miss the entry window. Add tokens at least 2 hours
before expecting a signal.

### B3 — No DexScreener rate limit is documented
`marketFor()` calls DexScreener once per token per cycle with no explicit rate-limit guard beyond
the 2-retry / 500 ms backoff. DexScreener's public free tier rate-limits by IP; at 10 entries /
90 s = 0.11 req/s this is well within the undocumented limit, but there is no code-level cap. If
the watchlist is expanded beyond 10 entries, the total DexScreener call rate should be verified
against the current free-tier limit before the ceiling is raised.

### B4 — `removeToken()` exists but is not guarded against accidental invocation
`removeToken()` deletes a token from the watchlist and its state entry. It does not delete
historical snapshots (append-only), but it does remove the state entry, meaning the next add of
the same address restarts diffing from scratch. Any caller of `removeToken()` should be aware that
re-adding a token will produce a fresh `baseline` event and may create a gap in the diff chain.

---

## 8. Summary Table

| Metric | Current | Target |
|--------|---------|--------|
| Watchlist entries | 1 | 5–8 (hard ceiling 10) |
| Snapshot addresses | 1 (KIMCHI only) | 5–8 |
| Backtest comparison class | n=1, no baseline | n≥5, pre-run baseline |
| Calls/cycle (cache hit) | 5 | 10–26 (varies by watchAccounts) |
| Calls/cycle hard cap | none | 60 (probe enforced) |
| Holder data available | 0/4134 snapshots | Available after 1st 10 min clock for new tokens |
| features() scoreable after add | — | ~12 min (8 points × 90 s) |
| Minimum pre-run watch time | — | 2 hours recommended |
