#!/usr/bin/env node
/**
 * watch-token — pin one mint and record its curve.
 *
 * winner-watch measures whatever is trending this run; a token that leaves the
 * trending set stops being measured, so its top-to-rug curve is never captured.
 * This script pins a single mint and appends one compact row per tick to
 * `data/winner-watch/pinned-<mint>.jsonl`. It never writes tokens.jsonl or
 * snapshots.jsonl and never edits any other file.
 *
 *   node scripts/watch-token.cjs <mint> [--pair=<addr>] [--every=300] [--max=72]
 *   node scripts/watch-token.cjs <mint> --once
 *
 * --pair pins the reference pool (default: highest-liquidity pool for the mint).
 * --every seconds between ticks (default 300 = 5 min), --max hard tick cap so an
 * unattended run always ends on its own. --once records one row and exits.
 *
 * Each row records, measured and never interpolated:
 *   - price/priceNative, liquidity, volume 1h/6h/24h, price change m5/1h/6h/24h
 *   - 1h buys/sells, pool count and whole-mint liquidity across every pool
 *   - the token-2022 transferFeeConfig read from the mint account itself:
 *     basis points, max fee, fee authority, withdraw authority, withheld amount
 *     and the withheld delta since the previous row (the fee accrual per tick)
 *
 * Read-only over public data. No key, no wallet, no execution path.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'winner-watch');
const DEX = 'https://api.dexscreener.com/latest/dex';
const RPC = process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';

const argv = process.argv.slice(2);
const mint = argv.find((a) => !a.startsWith('--'));
const flag = (name, dflt) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : dflt;
};
const has = (name) => argv.includes(`--${name}`);

if (!mint) {
  console.error('usage: node scripts/watch-token.cjs <mint> [--pair=<addr>] [--every=300] [--max=72] [--once]');
  process.exit(2);
}

const PIN_PAIR = flag('pair', null);
const ONCE = has('once');
const EVERY = Math.max(30, Number(flag('every', '300')) || 300);
const MAX = ONCE ? 1 : Math.max(1, Math.min(2880, Number(flag('max', '72')) || 72));
const OUT = path.join(DIR, `pinned-${mint}.jsonl`);
const STATUS = path.join(DIR, `pinned-${mint}.status.json`);

process.stdout.on('error', (err) => { if (err && err.code === 'EPIPE') process.exit(0); });

const nowIso = () => new Date().toISOString();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function jfetch(url, init, timeout = 12000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...(init || {}), signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

/** Every solana pool for the mint, highest liquidity first. */
async function poolsFor(m) {
  const d = await jfetch(`${DEX}/tokens/${m}`);
  return ((d && d.pairs) || [])
    .filter((p) => p.chainId === 'solana')
    .sort((a, b) => (num(b.liquidity && b.liquidity.usd) || 0) - (num(a.liquidity && a.liquidity.usd) || 0));
}

/**
 * token-2022 transfer fee, read from the mint account. This is the layer
 * RugCheck has reported incorrectly on this class of token, so it is read
 * from the chain and not from any index.
 */
async function feeFor(m) {
  try {
    const body = {
      jsonrpc: '2.0', id: 1, method: 'getAccountInfo',
      params: [m, { encoding: 'jsonParsed' }],
    };
    const j = await jfetch(RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, 12000);
    const info = j && j.result && j.result.value && j.result.value.data
      && j.result.value.data.parsed && j.result.value.data.parsed.info;
    if (!info) return { readable: false, error: (j && j.error && j.error.message) || 'no account data' };
    const ext = (info.extensions || []).find((e) => e.extension === 'transferFeeConfig');
    const out = {
      readable: true,
      program: j.result.value.data.program || null,
      mintAuthority: info.mintAuthority || null,
      freezeAuthority: info.freezeAuthority || null,
    };
    if (ext && ext.state) {
      const s = ext.state;
      const f = (x) => (x ? { bps: x.transferFeeBasisPoints, maxFee: x.maximumFee, epoch: x.epoch } : null);
      out.bps = s.newerTransferFee ? num(s.newerTransferFee.transferFeeBasisPoints) : null;
      out.maxFee = s.newerTransferFee ? num(s.newerTransferFee.maximumFee) : null;
      out.newer = f(s.newerTransferFee);
      out.older = f(s.olderTransferFee);
      out.feeAuthority = s.transferFeeConfigAuthority || null;
      out.withdrawAuthority = s.withdrawWithheldAuthority || null;
      out.withheld = num(s.withheldAmount);
    }
    return out;
  } catch (e) {
    return { readable: false, error: e.message };
  }
}

function lastRow() {
  try {
    const lines = fs.readFileSync(OUT, 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try { return JSON.parse(lines[i]); } catch { /* keep looking */ }
    }
  } catch { /* no file yet */ }
  return null;
}

async function tick(i) {
  const pools = await poolsFor(mint);
  if (!pools.length) throw new Error('no live pool returned for this mint');
  const ref = (PIN_PAIR && pools.find((p) => p.pairAddress === PIN_PAIR)) || pools[0];
  const chg = ref.priceChange || {};
  const vol = ref.volume || {};
  const tx1 = (ref.txns && ref.txns.h1) || {};
  const fee = await feeFor(mint);

  const prev = lastRow();
  const withheldDelta = (fee.readable && fee.withheld != null && prev && prev.fee && prev.fee.withheld != null)
    ? fee.withheld - prev.fee.withheld
    : null;

  const liqAll = +pools.reduce((t, p) => t + (num(p.liquidity && p.liquidity.usd) || 0), 0).toFixed(2);

  const row = {
    at: nowIso(),
    n: i,
    mint,
    symbol: ref.baseToken && ref.baseToken.symbol,
    refPair: ref.pairAddress,
    dex: ref.dexId,
    quote: ref.quoteToken && ref.quoteToken.symbol,
    priceUsd: num(ref.priceUsd),
    priceNative: num(ref.priceNative),
    liq: num(ref.liquidity && ref.liquidity.usd),
    liqAll,
    pools: pools.length,
    vol: { h1: num(vol.h1), h6: num(vol.h6), h24: num(vol.h24) },
    chg: { m5: num(chg.m5), h1: num(chg.h1), h6: num(chg.h6), h24: num(chg.h24) },
    tx1: { buys: num(tx1.buys), sells: num(tx1.sells) },
    fee: fee.readable ? {
      readable: true,
      bps: fee.bps != null ? fee.bps : null,
      maxFee: fee.maxFee != null ? fee.maxFee : null,
      feeAuthority: fee.feeAuthority || null,
      withdrawAuthority: fee.withdrawAuthority || null,
      withheld: fee.withheld != null ? fee.withheld : null,
      withheldDelta,
      mintAuthority: fee.mintAuthority || null,
      freezeAuthority: fee.freezeAuthority || null,
    } : { readable: false, error: fee.error },
  };

  if (!ONCE || true) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(OUT, JSON.stringify(row) + '\n');
    fs.writeFileSync(STATUS, JSON.stringify({
      at: row.at, mint, tick: i, max: MAX, everySec: EVERY, out: path.relative(ROOT, OUT), pid: process.pid,
    }, null, 1));
  }

  const px = row.priceUsd != null ? '$' + row.priceUsd : '—';
  const feeS = row.fee.readable
    ? `${row.fee.bps != null ? row.fee.bps / 100 + '%' : 'no-fee-ext'} auth=${(row.fee.feeAuthority || 'none').slice(0, 8)} withheld=${row.fee.withheld != null ? row.fee.withheld : '—'}${row.fee.withheldDelta != null ? ` (+${row.fee.withheldDelta})` : ''}`
    : `unreadable (${row.fee.error})`;
  console.log(`${row.at} #${i + 1}/${MAX} ${row.symbol} ${px} liq=$${row.liq} allPools=${row.pools}/$${liqAll} ` +
    `5m=${row.chg.m5}% 1h=${row.chg.h1}% 6h=${row.chg.h6}% 1hB/S=${row.tx1.buys}/${row.tx1.sells} | ${feeS}`);
  return row;
}

(async () => {
  for (let i = 0; i < MAX; i++) {
    try {
      await tick(i);
    } catch (e) {
      console.error(`${nowIso()} tick ${i + 1} failed: ${e.message}`);
    }
    if (i + 1 < MAX) await sleep(EVERY * 1000);
  }
  console.log(`${nowIso()} done — ${MAX} tick(s), rows in ${path.relative(ROOT, OUT)}`);
})();
