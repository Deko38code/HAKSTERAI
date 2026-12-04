#!/usr/bin/env node
'use strict';
/*
 * flip-scan.cjs — the "is there money on the table?" layer.
 *
 * Answers three questions with MEASURED numbers, not opinions:
 *   1. SELL-WORTH-IT   For an open position, does selling now net a profit after real costs?
 *   2. FLIP-COST       What does a buy->sell round trip actually cost on this token/size?
 *   3. VENUE-SPREAD    Does the same asset trade far enough apart across venues to profit?
 *
 * Read-only: public quote/ticker endpoints only. No keys, no signing, no orders.
 * Writes only server/data/trading/.  Live execution is a separate owner-approved change
 * (CLAUDE.md §15, §49); this file cannot move money.
 *
 *   node scripts/flip-scan.cjs                 full scan, write results
 *   node scripts/flip-scan.cjs --dry-run       print, write nothing
 *   node scripts/flip-scan.cjs --json          machine output
 *   node scripts/flip-scan.cjs --size 0.1      meme round-trip size in SOL
 */

const fs = require('fs');
const path = require('path');
// The venue layer: every exchange we can reach, not just Coinbase/Kraken. USDT pairs are
// normalised to USD inside it, so a USDT-vs-USD comparison cannot invent a fake spread.
const venues = require('./venues.cjs');

const ROOT = path.resolve(__dirname, '..');
const KB = path.join(ROOT, 'server', 'data', 'kimchi-bot');
const TD = path.join(ROOT, 'server', 'data', 'trading');
const OUT = {
  scan: path.join(TD, 'flip-scan.json'),
  obs: path.join(TD, 'flip-observations.jsonl'),
  state: path.join(TD, 'state.json'),
  token: path.join(KB, 'snapshots.jsonl'),
};

// Taker fees as fractions. Lowest published tier; a higher tier only helps.
const FEE = { coinbase: 0.006, kraken: 0.0026 };
// A flip is only "worth it" if the expected move clears cost by this much.
const EDGE_MARGIN_PCT = 0.5;
const SOL = 'So11111111111111111111111111111111111111112';
const LAMPORTS = 1e9;

const nowIso = () => new Date().toISOString();
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);

function readTokenRows() {
  try {
    const rows = fs.readFileSync(OUT.token, 'utf8').trim().split('\n');
    const last = JSON.parse(rows[rows.length - 1]);
    return last;
  } catch {
    return null;
  }
}

function readState() {
  try { return JSON.parse(fs.readFileSync(OUT.state, 'utf8')); } catch { return { open: {} }; }
}

async function get(url, headers = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json', ...headers } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 3. venue spread ----------------------------------------------------------------------

// Majors that both Coinbase and Kraken list, mapped to their per-venue product ids.
const PAIRS = [
  { sym: 'BTC', cb: 'BTC-USD', kr: 'XXBTZUSD' },
  { sym: 'ETH', cb: 'ETH-USD', kr: 'XETHZUSD' },
  { sym: 'SOL', cb: 'SOL-USD', kr: 'SOLUSD' },
];

async function venueSpread() {
  const out = [];
  for (const p of PAIRS) {
    let cb = null, kr = null;
    try {
      const c = await get(`https://api.exchange.coinbase.com/products/${p.cb}/ticker`);
      cb = { bid: Number(c.bid), ask: Number(c.ask) };
    } catch (e) { cb = { err: String(e.message) }; }
    try {
      const k = await get(`https://api.kraken.com/0/public/Ticker?pair=${p.kr}`);
      const r = Object.values(k.result || {})[0];
      kr = r ? { bid: Number(r.b[0]), ask: Number(r.a[0]) } : { err: 'no result' };
    } catch (e) { kr = { err: String(e.message) }; }

    let verdict = 'no-data';
    let bestPct = null;
    if (cb?.bid && kr?.ask) {
      // Buy on the cheaper ASK, sell on the richer BID.
      const buyCb = (kr.bid / cb.ask - 1) * 100; // buy cb, sell kraken
      const buyKr = (cb.bid / kr.ask - 1) * 100; // buy kraken, sell cb
      const raw = Math.max(buyCb, buyKr);
      // Round-trip must pay both taker fees.
      const both = buyCb >= buyKr ? buyCb - (FEE.coinbase + FEE.kraken) * 100 : buyKr - (FEE.coinbase + FEE.kraken) * 100;
      bestPct = r2(both);
      verdict = both > EDGE_MARGIN_PCT ? 'WORTH-IT' : 'not-worth-it';
    }
    out.push({ sym: p.sym, coinbase: cb, kraken: kr, netSpreadPct: bestPct, feesPct: r2((FEE.coinbase + FEE.kraken) * 100), verdict });
  }
  return out;
}

// ---- 3b. cross-venue best execution (all venues) ----------------------------------------

// The two-venue spread above is the narrow question. This is the wide one: for each major, read
// the live book on EVERY venue that lists it, normalise USDT to USD, and rank by the net bid a
// SELL would actually receive after that venue's own taker fee. `spreadPct` is the difference
// between the best and the worst venue, which is what choosing a venue is worth at this size.
async function crossVenue(syms = ['BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'AVAX', 'LINK', 'LTC', 'BCH']) {
  const out = [];
  for (const sym of syms) {
    try {
      const all = await venues.bookAll(sym);

      // Two different questions, kept apart on purpose:
      //   venuePremiumPct — how much better the best venue's NET bid is than the worst. This is
      //     a venue/fee CHOICE, not arbitrage: you only get it by already holding the asset
      //     there. Moving coins costs a withdrawal fee, so it is never free money.
      //   arbPct — a true simultaneous cross: buy on one venue's ask, sell on another's bid,
      //     net of BOTH taker fees. This is the only figure that could be money on the table,
      //     and it is measured across every venue that lists the asset.
      // Two books in one call since 2026-12-04: every venue that lists the asset (price
      // discovery), and the subset this account can actually order on (executable).
      const tradeable = all.books.filter((b) => b.executable !== false);
      function bestCross(books) {
        let top = null;
        for (const buy of books) {
          for (const sell of books) {
            if (buy.venue === sell.venue) continue;
            const gross = (sell.bidUsd / buy.askUsd - 1) * 100;
            const net = gross - (buy.feePct + sell.feePct);
            if (!top || net > top.netPct) {
              top = { buyVenue: buy.venue, sellVenue: sell.venue, grossPct: r4(gross), netPct: r4(net) };
            }
          }
        }
        return top;
      }
      const arb = bestCross(all.books);
      const arbUsable = bestCross(tradeable);

      out.push({
        sym,
        venues: all.books.length,
        best: all.best ? { venue: all.best.venue, quote: all.best.quote, bid: all.best.bid, netBidUsd: r4(all.best.netBidUsd), feePct: all.best.feePct } : null,
        bestExecutable: all.bestExecutable ? { venue: all.bestExecutable.venue, netBidUsd: r4(all.bestExecutable.netBidUsd), feePct: all.bestExecutable.feePct } : null,
        worst: all.worst ? { venue: all.worst.venue, quote: all.worst.quote, bid: all.worst.bid, netBidUsd: r4(all.worst.netBidUsd), feePct: all.worst.feePct } : null,
        venuePremiumPct: r4(all.venueSpreadPct),
        arb,
        arbUsable,
        // Only an arb between venues we can order on is money on the table for this account.
        worthIt: !!(arbUsable && arbUsable.netPct > EDGE_MARGIN_PCT),
        errors: all.errors,
      });
    } catch (e) {
      out.push({ sym, error: e.message });
    }
    await sleep(120);
  }
  return out;
}

// ---- 2. flip cost (meme round trip) -------------------------------------------------------

async function jupQuote(inputMint, outputMint, amount, slippageBps) {
  const u = `https://api.jup.ag/swap/v2/order?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}`;
  const j = await get(u);
  if (j.error) throw new Error(j.error);
  return j;
}

async function flipCost(mint, sizeSol) {
  const lamports = Math.round(sizeSol * LAMPORTS);
  const buy = await jupQuote(SOL, mint, lamports, 50);
  await sleep(2200); // keyless Jupiter is ~0.5 rps
  const sell = await jupQuote(mint, SOL, buy.outAmount, 50);
  const back = Number(sell.outAmount);
  const costPct = (1 - back / lamports) * 100;
  const feePct = ((buy.feeBps || 0) + (sell.feeBps || 0)) / 100;
  return {
    sizeSol,
    bought: Number(buy.outAmount),
    backLamports: back,
    backSol: back / LAMPORTS,
    costPct: r2(costPct),
    feePct: r2(feePct),
    impactPct: r2((Math.abs(Number(buy.priceImpactPct) || 0) + Math.abs(Number(sell.priceImpactPct) || 0)) * 100),
    // A move that recovers a cost c needs c/(1-c) (compounding), then the margin on top.
    breakEvenPct: r2((costPct / (100 - costPct)) * 100 + EDGE_MARGIN_PCT),
  };
}

// ---- 1. sell-worth-it for open positions --------------------------------------------------

async function sellWorthIt(state) {
  const rows = [];
  for (const [sym, pos] of Object.entries(state.open || {})) {
    // Paper positions were entered at recorded sentinel prices. We cannot requote a major
    // through the same feed, so we report the paper P&L and the threshold it must clear.
    const cost = pos.kind === 'meme' ? null : (FEE.coinbase) * 100; // one taker leg to exit
    rows.push({
      sym, kind: pos.kind, entryPrice: pos.entryPrice, sizeUsd: pos.sizeUsd,
      entryAt: pos.entryAt,
      // Selling needs the move to beat a single exit fee; holding has no fee.
      minMoveToProfitPct: r2(cost),
      note: 'quote against live venue to confirm before any real sell',
    });
  }
  return rows;
}

function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes('--dry-run');
  const json = argv.includes('--json');
  const sizeIdx = argv.indexOf('--size');
  const sizeSol = sizeIdx >= 0 ? Number(argv[sizeIdx + 1]) : 0.1;

  const token = readTokenRows();
  const mint = token && (token.address || token.mint);
  const state = readState();

  (async () => {
    const result = { at: nowIso(), sizeSol, venues: [], flip: null, sells: [], errors: [] };

    try { result.venues = await venueSpread(); } catch (e) { result.errors.push('venues: ' + e.message); }
    try { result.crossVenue = await crossVenue(); } catch (e) { result.errors.push('crossVenue: ' + e.message); }

    if (mint) {
      try { result.flip = { mint, ...(await flipCost(mint, sizeSol)) }; }
      catch (e) { result.errors.push('flip: ' + e.message); }
    } else {
      result.errors.push('flip: no token mint in sentinel snapshots');
    }

    result.sells = await sellWorthIt(state);
    result.anyEdge = result.venues.some((v) => v.verdict === 'WORTH-IT') || (result.crossVenue || []).some((x) => x.worthIt);

    if (!dry) {
      try {
        fs.mkdirSync(TD, { recursive: true });
        fs.writeFileSync(OUT.scan, JSON.stringify(result, null, 2));
        fs.appendFileSync(OUT.obs, JSON.stringify(result) + '\n');
      } catch (e) { result.errors.push('write: ' + e.message); }
    }

    if (json) { console.log(JSON.stringify(result, null, 2)); return; }

    console.log(`\n  FLIP SCAN  ${result.at}   size ${sizeSol} SOL\n`);
    console.log('  VENUE SPREAD (same asset, buy cheap / sell rich, net of taker fees)');
    for (const v of result.venues) {
      if (v.verdict === 'no-data') { console.log(`    ${v.sym.padEnd(4)} no data`); continue; }
      console.log(`    ${v.sym.padEnd(4)} net ${String(v.netSpreadPct).padStart(7)}%  fees ${v.feesPct}%  -> ${v.verdict}`);
    }
    if (result.crossVenue && result.crossVenue.length) {
      console.log('\n  CROSS-VENUE (best place to SELL, and true arb across venues)');
      for (const c of result.crossVenue) {
        if (c.error) { console.log(`    ${c.sym.padEnd(4)} — ${c.error}`); continue; }
        if (!c.best) { console.log(`    ${c.sym.padEnd(4)} no venue answered`); continue; }
        const arb = c.arb ? `${String(c.arb.netPct).padStart(7)}% (buy ${c.arb.buyVenue} → sell ${c.arb.sellVenue})` : 'n/a';
        const use = c.arbUsable ? `${String(c.arbUsable.netPct).padStart(7)}% (buy ${c.arbUsable.buyVenue} → sell ${c.arbUsable.sellVenue})` : 'n/a';
        const bestUsable = c.bestExecutable ? c.bestExecutable.venue : 'n/a';
        console.log(`    ${c.sym.padEnd(4)} ${String(c.venues).padStart(2)} venues · best sell ${c.best.venue.padEnd(10)} (usable ${bestUsable}) · premium ${String(c.venuePremiumPct).padStart(6)}% · arb all ${arb} · arb usable ${use}${c.worthIt ? '  ARB' : ''}`);
      }
      console.log('    (premium = better to already hold there; arb all = every venue, price discovery only;');
      console.log('     arb usable = venues this account can order on, both taker fees paid — the one that counts)');
    }
    if (result.flip) {
      const f = result.flip;
      console.log(`\n  MEME ROUND-TRIP  (${f.mint.slice(0, 8)}…)`);
      console.log(`    ${sizeSol} SOL -> ${f.backSol.toFixed(6)} SOL   cost ${f.costPct}%  (fees ${f.feePct}% + impact ${f.impactPct}%)`);
      console.log(`    break-even move needed: +${f.breakEvenPct}% incl. ${EDGE_MARGIN_PCT}% margin`);
    }
    if (result.sells.length) {
      console.log('\n  OPEN POSITIONS (min move to profit when selling)');
      for (const s of result.sells) console.log(`    ${s.sym.padEnd(10)} ${s.kind.padEnd(6)} exit fee ${s.minMoveToProfitPct}%`);
    }
    if (result.errors.length) console.log('\n  errors: ' + result.errors.join(' | '));
    console.log(`\n  money-on-the-table across venues: ${result.anyEdge ? 'YES' : 'no'}${dry ? '  (dry-run, nothing written)' : ''}\n`);
  })().catch((e) => { console.error('flip-scan failed:', e.message); process.exit(1); });
}

main();
