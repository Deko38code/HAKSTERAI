#!/usr/bin/env node
'use strict';
/*
 * alpaca-paper.cjs — the Alpaca PAPER lane: a real order endpoint with fake funds.
 *
 * Why this exists: the engine can already read books and decide exits, but it has never placed an
 * order anywhere it can measure. Alpaca's paper host is the one venue in the layer that gives a
 * genuine fill, a genuine account, and zero risk — so "signal → order → fill → P&L" can be proven
 * end to end before a cent is at stake.
 *
 * Hard rules baked into this file:
 *   - It only ever talks to https://paper-api.alpaca.markets. There is no live-host code path here
 *     at all, so it cannot be turned into a funded order lane by an env flag.
 *   - It never prints a key. Key presence is reported by NAME and count only (§9, §23, §31).
 *   - A round trip needs an explicit --yes. Nothing is sent by a bare run.
 *   - Fees are reported in two separate figures: what the API actually filled, and an assumed
 *     published-tier fee. A fee that turns out to be deducted from quantity is measured from the
 *     fill itself rather than assumed (§10, §13).
 *
 *   node scripts/alpaca-paper.cjs --status                 keys? account? paper host reachable?
 *   node scripts/alpaca-paper.cjs --roundtrip BTC --notional 50 --yes
 *   node scripts/alpaca-paper.cjs --ledger                 every round trip recorded so far
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'server', 'data', 'trading');
const LEDGER = path.join(DATA, 'alpaca-paper.jsonl');

const PAPER_HOST = 'https://paper-api.alpaca.markets';
const DATA_HOST = 'https://data.alpaca.markets';
const KEYS = ['ALPACA_API_KEY', 'ALPACA_API_SECRET'];
// Alpaca's published crypto taker tier below $100k 30-day volume. Labelled an ASSUMPTION in every
// figure it touches — the measured fill is reported separately.
const ASSUMED_TAKER_PCT = 0.25;

const nowIso = () => new Date().toISOString();

// ---- env: read the owner's secret files in-process, never echo a value ----------------------

// ~/.secrets.env is the file `/home/ghost/bin/secret-add` writes. Loading it here means the lane
// works from a plain `npm run` without the owner having to source anything, and the value still
// never leaves this process (§23.3).
function loadEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const name = m[1];
    if (process.env[name]) continue; // a real env var wins
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[name] = val;
  }
}
function loadSecrets() {
  // A probe sets this so it can exercise the keyless path without ever picking up the owner's real
  // pair — no test may place an order or read a live account (§46.4).
  if (process.env.ALPACA_NO_SECRET_FILES === '1') return;
  for (const f of [path.join(process.env.HOME || '', '.secrets.env'), path.join(ROOT, 'server', '.env'), path.join(ROOT, '.env')]) loadEnvFile(f);
}

function keyState() {
  return KEYS.map((k) => ({ name: k, present: !!process.env[k] }));
}
function missingKeys() {
  return KEYS.filter((k) => !process.env[k]);
}

// ---- http (paper host only) ------------------------------------------------------------------

async function paperJson(pathname, opts = {}) {
  const [key, secret] = KEYS.map((k) => process.env[k]);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeoutMs || 12000);
  try {
    const res = await fetch(PAPER_HOST + pathname, {
      method: opts.method || 'GET',
      signal: ctl.signal,
      headers: {
        accept: 'application/json',
        'APCA-API-KEY-ID': key,
        'APCA-API-SECRET-KEY': secret,
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 300) }; }
    if (!res.ok) {
      const msg = (body && (body.message || body.error)) || `HTTP ${res.status}`;
      throw new Error(`paper ${pathname} → ${res.status}: ${msg}`);
    }
    return body;
  } finally {
    clearTimeout(t);
  }
}

// Last trade price, keyless endpoint on the data host. Used only to turn a dollar notional into a
// quantity the order API will accept.
async function lastPrice(symbol) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12000);
  try {
    const url = `${DATA_HOST}/v1beta3/crypto/us/latest/trades?symbols=${encodeURIComponent(symbol)}`;
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`price ${symbol} → HTTP ${res.status}`);
    const j = await res.json();
    const p = j && j.trades && j.trades[symbol] && j.trades[symbol].p;
    if (!(Number(p) > 0)) throw new Error(`no last trade for ${symbol}`);
    return Number(p);
  } finally {
    clearTimeout(t);
  }
}

// ---- orders ----------------------------------------------------------------------------------

function qtyFrom(notional, price) {
  // 8 dp, rounded DOWN so a dollar notional can never exceed itself by rounding up.
  const q = Math.floor((notional / price) * 1e8) / 1e8;
  if (!(q > 0)) throw new Error(`notional $${notional} is below one unit of precision at $${price}`);
  return q;
}

async function placeOrder(symbol, qty, side) {
  return paperJson('/v2/orders', {
    method: 'POST',
    body: { symbol, qty: String(qty), side, type: 'market', time_in_force: 'gtc' },
  });
}

async function waitForFill(orderId, tries = 20, ms = 750) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await paperJson('/v2/orders/' + encodeURIComponent(orderId));
    const s = last && last.status;
    if (s === 'filled' || s === 'canceled' || s === 'rejected' || s === 'expired') return last;
    await new Promise((r) => setTimeout(r, ms));
  }
  return last;
}

function fillOf(order) {
  const qty = Number(order && order.filled_qty);
  const px = Number(order && order.filled_avg_price);
  return {
    status: (order && order.status) || 'unknown',
    orderId: (order && order.id) || null,
    qty: Number.isFinite(qty) ? qty : null,
    price: Number.isFinite(px) ? px : null,
    notional: Number.isFinite(qty) && Number.isFinite(px) ? qty * px : null,
    at: (order && order.filled_at) || null,
  };
}

async function runRoundTrip(symbol, notional) {
  const missing = missingKeys();
  if (missing.length) {
    const e = new Error(`missing ${missing.join(' / ')} — add them with: ~/bin/secret-add ${missing[0]}`);
    e.code = 'NO_KEYS';
    throw e;
  }

  // 1. account — refuse to trade an account that cannot trade crypto.
  const acct = await paperJson('/v2/account');
  const out = {
    at: nowIso(), host: 'paper', symbol,
    account: {
      status: acct.status, tradingBlocked: acct.trading_blocked, cryptoStatus: acct.crypto_status,
      currency: acct.currency, equity: Number(acct.equity), cash: Number(acct.cash),
      buyingPower: Number(acct.buying_power),
    },
  };
  if (acct.trading_blocked) throw new Error('paper account is trading_blocked — cannot place an order');

  // 2. size the order off the live last trade.
  const px = await lastPrice(symbol);
  const qty = qtyFrom(notional, px);
  out.reference = { price: px, requestedQty: qty, notional };

  // 3. buy → fill.
  const buyOrder = await placeOrder(symbol, qty, 'buy');
  const buyFilled = fillOf(await waitForFill(buyOrder.id));
  out.buy = buyFilled;
  if (buyFilled.status !== 'filled' || !(buyFilled.qty > 0)) {
    throw new Error(`buy ${buyFilled.status} — nothing acquired, so nothing to sell (order ${buyFilled.orderId || 'n/a'})`);
  }

  // 4. sell the quantity that actually filled.
  let sellFilled;
  try {
    const sellOrder = await placeOrder(symbol, buyFilled.qty, 'sell');
    sellFilled = fillOf(await waitForFill(sellOrder.id));
  } catch (e) {
    out.sell = { status: 'failed', error: e.message };
    out.held = { symbol, qty: buyFilled.qty };
    out.verdict = 'BUY FILLED, SELL FAILED — paper account now holds this position';
    appendLedger(out);
    return out;
  }
  out.sell = sellFilled;
  if (sellFilled.status !== 'filled') {
    out.held = { symbol, qty: buyFilled.qty - (sellFilled.qty || 0) };
    out.verdict = `SELL ${sellFilled.status.toUpperCase()} — position not fully closed`;
    appendLedger(out);
    return out;
  }

  // 5. P&L, measured and assumed kept apart.
  const gross = sellFilled.notional - buyFilled.notional;
  const assumedFee = ((buyFilled.notional + sellFilled.notional) * ASSUMED_TAKER_PCT) / 100;
  // If the paper fill handed back less quantity than requested, the fee was taken out of the
  // asset. That difference is measured, not guessed.
  const qtyShortfall = Math.max(0, Number((qty - buyFilled.qty).toFixed(9)));
  out.realized = {
    grossUsd: r4(gross),
    assumedFeeUsd: r4(assumedFee),
    netIfFeeSeparateUsd: r4(gross - assumedFee),
    netPctOfNotional: r4(((gross - assumedFee) / notional) * 100),
    feeBasis: `assumed ${ASSUMED_TAKER_PCT}% taker per leg (published tier)`,
    measuredQtyShortfall: qtyShortfall || 0,
  };
  out.verdict = 'ROUND TRIP COMPLETE (paper)';
  appendLedger(out);
  return out;
}

const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);

function appendLedger(row) {
  fs.mkdirSync(DATA, { recursive: true });
  fs.appendFileSync(LEDGER, JSON.stringify(row) + '\n');
}

function readLedger() {
  try {
    return fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ---- cli -------------------------------------------------------------------------------------

function printStatus() {
  const ks = keyState();
  const present = ks.filter((k) => k.present).length;
  console.log(`\n  ALPACA PAPER LANE  ${nowIso()}`);
  console.log(`  host       ${PAPER_HOST}   (this lane has no live-host path)`);
  console.log(`  keys       ${present}/${KEYS.length}  ${ks.map((k) => `${k.name} ${k.present ? '✓' : '·'}`).join('  ')}  (names only, never values)`);
  if (present < KEYS.length) {
    console.log('\n  add the pair with the hidden prompt, one at a time — never through chat:');
    console.log('    in the CLI:  /secret ALPACA_API_KEY   then   /secret ALPACA_API_SECRET');
    console.log('    or a shell:  ~/bin/secret-add ALPACA_API_KEY   (needs a real terminal)');
    console.log('\n  both come from the Alpaca dashboard → Paper Trading → API Keys (free, instant).');
    console.log('  then:  node scripts/alpaca-paper.cjs --roundtrip BTC --notional 50 --yes\n');
    return 0;
  }
  return paperJson('/v2/account').then((a) => {
    console.log(`  account    status ${a.status}  crypto ${a.crypto_status}  blocked ${a.trading_blocked}`);
    console.log(`  equity     $${a.equity}   cash $${a.cash}   buying power $${a.buying_power}`);
    console.log('\n  ready:  node scripts/alpaca-paper.cjs --roundtrip BTC --notional 50 --yes\n');
    return 0;
  }).catch((e) => { console.log(`  account    ✗ ${e.message}\n`); return 1; });
}

function printLedger() {
  const rows = readLedger();
  if (!rows.length) return console.log('\n  no paper round trips recorded yet\n');
  console.log(`\n  ALPACA PAPER ROUND TRIPS (${rows.length})\n`);
  for (const r of rows) {
    const buy = r.buy && r.buy.status === 'filled' ? `buy ${r.buy.qty} @ ${r.buy.price}` : `buy ${(r.buy && r.buy.status) || 'n/a'}`;
    const sell = r.sell && r.sell.status === 'filled' ? `sell ${r.sell.qty} @ ${r.sell.price}` : `sell ${(r.sell && r.sell.status) || 'n/a'}`;
    const pnl = r.realized ? `  net ${r.realized.netIfFeeSeparateUsd} (${r.realized.netPctOfNotional}%)` : '';
    console.log(`    ${String(r.at).slice(0, 19)}  ${String(r.symbol).padEnd(8)} ${buy}  ${sell}${pnl}  ${r.verdict}`);
  }
  return console.log('');
}

async function main() {
  loadSecrets();
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');

  if (argv.includes('--ledger')) return printLedger();

  if (argv.includes('--roundtrip')) {
    // Refuse a live host even if an older env var is lying around — this file is paper or nothing.
    if (process.env.ALPACA_PAPER === '0' || process.env.ALPACA_LIVE === '1') {
      console.log('  refusing: this lane only ever runs on the paper host. Unset ALPACA_LIVE / ALPACA_PAPER=0.');
      process.exit(1);
    }
    if (!argv.includes('--yes')) {
      console.log('  refusing: add --yes to place the two paper orders (buy, then sell).');
      process.exit(1);
    }
    const symbol = (argv[argv.indexOf('--roundtrip') + 1] || 'BTC').toUpperCase();
    const nIdx = argv.indexOf('--notional');
    const notional = nIdx >= 0 ? Number(argv[nIdx + 1]) : 50;
    if (!(notional >= 1)) { console.log('  refusing: --notional must be at least $1 (the paper minimum).'); process.exit(1); }
    try {
      const r = await runRoundTrip(`${symbol}/USD`, notional);
      if (json) console.log(JSON.stringify(r, null, 2));
      else {
        console.log(`\n  ${r.verdict}`);
        if (r.reference) console.log(`  size       $${r.reference.notional} ≈ ${r.reference.requestedQty} ${symbol} @ ref ${r.reference.price}`);
        if (r.buy) console.log(`  buy        ${r.buy.status} ${r.buy.qty} @ ${r.buy.price}  ($${r4(r.buy.notional)})`);
        if (r.sell) console.log(`  sell       ${r.sell.status} ${r.sell.qty ?? '-'} @ ${r.sell.price ?? '-'}  ($${r4(r.sell.notional)})`);
        if (r.realized) {
          console.log(`  gross      $${r.realized.grossUsd}`);
          console.log(`  fee        -$${r.realized.assumedFeeUsd}   ${r.realized.feeBasis}`);
          console.log(`  net        $${r.realized.netIfFeeSeparateUsd}   ${r.realized.netPctOfNotional}% of notional`);
          if (r.realized.measuredQtyShortfall) console.log(`  measured   ${r.realized.measuredQtyShortfall} ${symbol} short on the buy fill — the fee was taken from quantity, so do not subtract it twice`);
        }
        if (r.held) console.log(`  HELD       ${r.held.qty} ${r.held.symbol} still in the paper account`);
        console.log(`  ledger     ${path.relative(ROOT, LEDGER)}\n`);
      }
      process.exit(r.verdict === 'ROUND TRIP COMPLETE (paper)' ? 0 : 1);
    } catch (e) {
      if (e.code === 'NO_KEYS') { console.log(`  ${e.message}`); console.log('  (the pair comes from Alpaca → Paper Trading → API Keys; free, instant.)\n'); process.exit(2); }
      console.log(`  round trip failed: ${e.message}\n`);
      process.exit(1);
    }
  }

  process.exit(await printStatus());
}

if (require.main === module) main();

module.exports = { qtyFrom, fillOf, runRoundTrip, loadSecrets, missingKeys, KEYS, PAPER_HOST, ASSUMED_TAKER_PCT };
