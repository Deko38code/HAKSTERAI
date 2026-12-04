#!/usr/bin/env node
/*
 * venue-layer-probe.mjs — pins the multi-venue layer so a later edit cannot quietly break it.
 *
 * Checks the things that matter for money-path honesty:
 *   1. USDT quotes are normalised to USD (a USDT pair never compared raw to a USD pair).
 *   2. Best-sell picks the highest NET bid, not the highest raw bid.
 *   3. A symbol a venue does not list is refused, not guessed.
 *   4. The live order path refuses without TRADING_MODE=live, and refuses again for an unproven
 *      adapter even when every key and a live mode are present (§46.4).
 *   5. Every venue in SYMBOLS has a reader and (where it claims one) a seller.
 *
 * Live network checks degrade to SKIP, and a skip is reported, never counted as a pass (§13).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const venues = require('../../scripts/venues.cjs');

let pass = 0, fail = 0, skip = 0;
const results = [];
function check(name, fn) {
  try {
    fn();
    pass++; results.push(`  ok   ${name}`);
  } catch (e) {
    fail++; results.push(`  FAIL ${name}\n       ${e.message}`);
  }
}
async function live(name, fn) {
  try {
    await fn();
    pass++; results.push(`  ok   ${name}`);
  } catch (e) {
    if (/fetch failed|ECONN|ETIMEDOUT|abort|HTTP 5|ENOTFOUND/i.test(e.message)) {
      skip++; results.push(`  SKIP ${name} — network: ${e.message}`);
    } else {
      fail++; results.push(`  FAIL ${name}\n       ${e.message}`);
    }
  }
}

// ---- 4. gating (offline, the most important half) -------------------------------------------

check('no live mode -> order refused', () => {
  const saved = process.env.TRADING_MODE;
  delete process.env.TRADING_MODE;
  assert.throws(() => venues.assertArmed('kraken'), /TRADING_MODE/);
  if (saved !== undefined) process.env.TRADING_MODE = saved;
});

check('live mode but no keys -> order refused', () => {
  const saved = process.env.TRADING_MODE;
  process.env.TRADING_MODE = 'live';
  assert.throws(() => venues.assertArmed('kraken'), /missing/);
  if (saved === undefined) delete process.env.TRADING_MODE; else process.env.TRADING_MODE = saved;
});

check('live mode + keys but unproven adapter -> order refused (§46.4)', () => {
  const saved = { mode: process.env.TRADING_MODE, k: process.env.KRAKEN_API_KEY, s: process.env.KRAKEN_API_SECRET };
  process.env.TRADING_MODE = 'live';
  process.env.KRAKEN_API_KEY = 'probe-key-not-a-secret';
  process.env.KRAKEN_API_SECRET = 'probe-secret-not-real';
  assert.throws(() => venues.assertArmed('kraken'), /unproven/);
  for (const [k, v] of Object.entries({ TRADING_MODE: saved.mode, KRAKEN_API_KEY: saved.k, KRAKEN_API_SECRET: saved.s })) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

check('placeMarketSell refuses a venue that does not list the symbol', async () => {
  await assert.rejects(() => venues.placeMarketSell('kraken', 'DOGE', 1), /does not list/);
});

check('placeMarketSell refuses qty <= 0', async () => {
  await assert.rejects(() => venues.placeMarketSell('kraken', 'BTC', 0), /qty must be/);
});

check('every SYMBOLS row has a reader for every venue it names', () => {
  for (const [sym, row] of Object.entries(venues.SYMBOLS)) {
    assert.ok(Object.keys(row).length > 0, `${sym} has no venue`);
    for (const v of Object.keys(row)) {
      assert.ok(venues.VENUE_META[v], `${sym}: unknown venue ${v}`);
    }
  }
});

check('XMR is Kraken-only; ADA is not listed on Gemini', () => {
  assert.deepEqual(Object.keys(venues.SYMBOLS.XMR), ['kraken']);
  assert.ok(!venues.SYMBOLS.ADA.gemini, 'ADA should not claim a Gemini listing');
});

check('no adapter reports armed while unproven', () => {
  for (const a of venues.adapters()) {
    if (!a.proven) assert.equal(a.armed, false, `${a.venue} claims armed but is unproven`);
  }
});

// ---- 1 + 2. live book + normalisation ------------------------------------------------------

await live('USDT basis is applied to a USDT venue (bidUsd != raw bid, but tracks it)', async () => {
  const basis = await venues.usdtUsd();
  assert.ok(basis > 0.9 && basis < 1.1, `basis ${basis} out of a sane band`);
  const b = await venues.book('binanceus', 'BTC');
  assert.equal(b.quote, 'USDT');
  assert.ok(Math.abs(b.bidUsd - b.bid * basis) < 1e-6, 'bidUsd is not bid * basis');
  assert.ok(Math.abs(b.netBidUsd - b.bid * basis * (1 - b.feePct / 100)) < 1e-6, 'netBidUsd not fee-adjusted');
});

await live('best-sell is the highest NET bid across venues', async () => {
  const all = await venues.bookAll('BTC');
  assert.ok(all.books.length >= 3, `only ${all.books.length} venues answered`);
  const maxNet = Math.max(...all.books.map((b) => b.netBidUsd));
  assert.ok(Math.abs(all.best.netBidUsd - maxNet) < 1e-6, 'best is not the max net bid');
  // The best net bid must not exceed the best raw bid (a fee can only reduce proceeds).
  const maxRaw = Math.max(...all.books.map((b) => b.bidUsd));
  assert.ok(all.best.netBidUsd <= maxRaw + 1e-9, 'net proceeds exceed raw bid');
});

await live('a USD venue is compared without a basis multiplier', async () => {
  const b = await venues.book('coinbase', 'BTC');
  assert.equal(b.quote, 'USD');
  assert.equal(b.basis, 1);
  assert.ok(Math.abs(b.bidUsd - b.bid) < 1e-9);
});

await live('venue spread across a 6-venue book is reported and small', async () => {
  const all = await venues.bookAll('ETH');
  assert.ok(Number.isFinite(all.venueSpreadPct), 'spread not computed');
  // Sanity: an executable spread this large would be a data error, not a market.
  assert.ok(Math.abs(all.venueSpreadPct) < 5, `implausible venue spread ${all.venueSpreadPct}%`);
});

console.log('\nVENUE LAYER PROBE');
for (const r of results) console.log(r);
console.log(`\n${pass} passed · ${skip} skipped · ${fail} failed`);
process.exit(fail ? 1 : 0);
