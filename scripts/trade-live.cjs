#!/usr/bin/env node
'use strict';
/*
 * trade-live.cjs — the trading bot's decision + execution loop.
 *
 * What it does, in the order a trader does it:
 *   1. MARKS every open position against a LIVE venue book (Kraken public, Coinbase fallback),
 *      so "is selling now worth it" is answered with a real bid, not a stale snapshot.
 *   2. DECIDES with net-of-cost numbers: take-profit, stop, time, and a profit-capture trailing
 *      rule that sells when money was on the table and is being given back.
 *   3. SCANS venue-listed majors for flips using live 24h features (washed-out range + volume),
 *      and quotes the meme round trip through Jupiter with real price impact.
 *   4. EXECUTES — paper by default: a fill is recorded at the real quoted price. Live is a
 *      separate, explicit arming path (TRADING_MODE=live + Kraken key + --live). Nothing signs
 *      unless every gate passes.
 *
 * Read-only against bot data. Writes only server/data/trading/.
 *
 *   node scripts/trade-live.cjs                  mark + decide + record (paper fills)
 *   node scripts/trade-live.cjs --dry-run        print decisions, write nothing
 *   node scripts/trade-live.cjs --scan           also rank live flip candidates
 *   node scripts/trade-live.cjs --report         daily target vs realized, with the capital math
 *   node scripts/trade-live.cjs --json           machine output
 *   node scripts/trade-live.cjs --seed           seed the live book from the paper book (once)
 *   node scripts/trade-live.cjs --live           permit live orders IF every gate passes
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// The venue layer: live books from every exchange we can reach, not just Kraken. Marks and
// exit prices come from the venue that would actually net the most after its own taker fee.
const venues = require('./venues.cjs');

const ROOT = path.resolve(__dirname, '..');
const KB = path.join(ROOT, 'server', 'data', 'kimchi-bot');
const TD = path.join(ROOT, 'server', 'data', 'trading');
const F = {
  paperState: path.join(TD, 'state.json'),
  liveState: path.join(TD, 'live-state.json'),
  policy: path.join(TD, 'policy.json'),
  ledger: path.join(TD, 'live-fills.jsonl'),
  scan: path.join(TD, 'live-scan.json'),
  tokenSnap: path.join(KB, 'snapshots.jsonl'),
};

const LAMPORTS = 1e9;
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const HOUR = 3600e3;
const FEE = { krakenTaker: 0.0026, coinbaseTaker: 0.006 };
// Round-trip cost, measured 2026-12-04 (see trade-paper.cjs): meme buy->sell 1.43% all-in,
// a major pays a taker on each of two legs = 1.20%. Charged both legs so a win is a real win.
const ROUND_TRIP = { meme: 1.43, major: 1.20 };
const EDGE_MARGIN_PCT = 0.5;

// Live-tradable universe: only assets a real venue lists, with that venue's product id.
// A coin the venue cannot fill is not tradable, however good its paper signal looked.
const VENUE = {
  bitcoin: { cb: 'BTC-USD', kr: 'XXBTZUSD', base: 'XBT' },
  ethereum: { cb: 'ETH-USD', kr: 'XETHZUSD', base: 'ETH' },
  solana: { cb: 'SOL-USD', kr: 'SOLUSD', base: 'SOL' },
  ripple: { cb: 'XRP-USD', kr: 'XRPUSD', base: 'XRP' },
  xrp: { cb: 'XRP-USD', kr: 'XRPUSD', base: 'XRP' },
  cardano: { cb: 'ADA-USD', kr: 'ADAUSD', base: 'ADA' },
  polkadot: { cb: 'DOT-USD', kr: 'DOTUSD', base: 'DOT' },
  chainlink: { cb: 'LINK-USD', kr: 'LINKUSD', base: 'LINK' },
  cosmos: { cb: 'ATOM-USD', kr: 'ATOMUSD', base: 'ATOM' },
  algorand: { cb: 'ALGO-USD', kr: 'ALGOUSD', base: 'ALGO' },
  tezos: { cb: 'XTZ-USD', kr: 'XTZUSD', base: 'XTZ' },
  'ethereum-classic': { cb: 'ETC-USD', kr: 'ETCUSD', base: 'ETC' },
  litecoin: { cb: 'LTC-USD', kr: 'LTCUSD', base: 'LTC' },
  'bitcoin-cash': { cb: 'BCH-USD', kr: 'BCHUSD', base: 'BCH' },
  avalanche: { cb: 'AVAX-USD', kr: 'AVAXUSD', base: 'AVAX' },
  monero: { cb: null, kr: 'XXMRZUSD', base: 'XMR' }, // Kraken only — Coinbase does not list it
};

const DEFAULT_LIVE_POLICY = {
  perTradeUsd: 50,
  maxOpen: 3,
  dailyLossUsd: 100,
  targetDailyUsd: 1000,
  minProfitUsd: 2, // money on the table worth taking
  armProfitPct: 3, // only start trailing once the position is up this much
  giveBackPct: 1.5, // sell after giving back this much of the peak
  takeProfitPct: 12,
  stopLossPct: 8,
  maxHoldHours: 48,
  allowNewEntries: false,
};

const nowIso = () => new Date().toISOString();
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const pct = (v) => (Number.isFinite(v) ? v : null);

// ---- io -------------------------------------------------------------------------------------

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function lastJsonlRow(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  } catch {
    return null;
  }
}

function httpJson(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  return fetch(url, {
    method: opts.method || 'GET',
    signal: ctl.signal,
    headers: { accept: 'application/json', ...(opts.headers || {}) },
    body: opts.body,
  })
    .then(async (res) => {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .finally(() => clearTimeout(t));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- live prices ----------------------------------------------------------------------------

// Kraken ticker carries the live 24h book we need for both exits and the flip scan:
// bid/ask now, last price, today's open, and 24h high/low/volume.
async function krakenTicker(pair) {
  const j = await httpJson(`https://api.kraken.com/0/public/Ticker?pair=${pair}`);
  if (j.error && j.error.length) throw new Error(j.error.join(','));
  const r = Object.values(j.result || {})[0];
  if (!r) throw new Error('no result');
  const bid = Number(r.b[0]);
  const ask = Number(r.a[0]);
  const last = Number(r.c[0]);
  const hi24 = Number(r.h[1]);
  const lo24 = Number(r.l[1]);
  // Kraken's `o` is today's open as a SCALAR string (not the [today, 24h] array the other
  // fields use) — indexing it as an array yields a single digit and a nonsense percentage.
  // The 24h reference that is actually comparable is the 24h VWAP (p[1]).
  const openToday = Number(r.o);
  const vwap24 = Number(r.p[1]);
  const vol24 = Number(r.v[1]);
  return {
    venue: 'kraken',
    bid,
    ask,
    last,
    hi24,
    lo24,
    openToday,
    vwap24,
    vol24,
    rangePos: hi24 > lo24 ? ((last - lo24) / (hi24 - lo24)) * 100 : 50,
    chg24: vwap24 > 0 ? (last / vwap24 - 1) * 100 : null,
  };
}

async function coinbaseTicker(product) {
  const j = await httpJson(`https://api.exchange.coinbase.com/products/${product}/ticker`);
  const bid = Number(j.bid);
  const ask = Number(j.ask);
  return { venue: 'coinbase', bid, ask, last: Number(j.price), hi24: null, lo24: null, open24: null, vol24: null, rangePos: null, chg24: null };
}

// Internal coin slug -> the ticker the venue layer keys on.
const TICKER = {
  bitcoin: 'BTC', ethereum: 'ETH', solana: 'SOL', ripple: 'XRP', xrp: 'XRP',
  cardano: 'ADA', polkadot: 'DOT', chainlink: 'LINK', cosmos: 'ATOM', algorand: 'ALGO',
  tezos: 'XTZ', 'ethereum-classic': 'ETC', litecoin: 'LTC', 'bitcoin-cash': 'BCH',
  avalanche: 'AVAX', monero: 'XMR',
};

// Sell into the bid — on the venue that actually nets the most after its own taker fee.
// Every venue that lists the asset is measured in parallel, USDT quotes are normalised to USD,
// and the winner's bid is what this position is marked at. Kraken+Coinbase remain the fallback
// for any asset the venue layer does not cover.
async function liveMajor(sym) {
  const tick = TICKER[sym];
  if (tick && venues.SYMBOLS[tick]) {
    try {
      const all = await venues.bookAll(tick);
      // Mark and execute on the best venue this account can actually order on; the widest book
      // (which may be a geo-restricted venue) is price discovery only.
      const pick = all.bestExecutable || all.best;
      if (pick) {
        const b = pick;
        return {
          sym, venue: b.venue, bid: b.bidUsd, ask: b.askUsd, last: b.last,
          hi24: null, lo24: null, vol24: b.vol24, chg24: b.chg24, rangePos: b.rangePos,
          netBidUsd: b.netBidUsd, exitFeePct: b.feePct, venueCount: all.books.length,
          venueSpreadPct: all.venueSpreadPct,
        };
      }
      // No venue answered through the layer — fall through to the legacy single-venue path.
    } catch { /* fall through */ }
  }
  const v = VENUE[sym];
  if (!v) return { sym, error: `no venue listing for "${sym}"` };
  let krakenErr = null;
  if (v.kr) {
    try {
      return { sym, ...(await krakenTicker(v.kr)) };
    } catch (e) {
      krakenErr = e.message;
    }
  }
  if (v.cb) {
    try {
      return { sym, ...(await coinbaseTicker(v.cb)) };
    } catch (e) {
      return { sym, error: `kraken: ${krakenErr || 'n/a'} · coinbase: ${e.message}` };
    }
  }
  return { sym, error: `kraken: ${krakenErr || 'n/a'} · no coinbase listing` };
}

async function jupQuote(inputMint, outputMint, amount, slippageBps) {
  const u = `https://api.jup.ag/swap/v2/order?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}`;
  const j = await httpJson(u);
  if (j.error) throw new Error(j.error);
  return j;
}

// ---- marks ----------------------------------------------------------------------------------

function markMajor(pos, live) {
  if (live.error) return { sym: live.sym, error: live.error };
  const price = live.bid; // what a sell actually gets
  return {
    sym: live.sym,
    venue: live.venue,
    price,
    ask: live.ask,
    grossPct: (price / pos.entryPrice - 1) * 100,
    rangePos: pct(live.rangePos),
    chg24: pct(live.chg24),
    vol24: live.vol24,
    // Which venue gave this price, what it charged, and how many venues were compared — so a
    // report can show that "is selling worth it" was answered by the best book available.
    exitFeePct: pct(live.exitFeePct),
    venueCount: live.venueCount ?? null,
    venueSpreadPct: pct(live.venueSpreadPct),
    at: nowIso(),
  };
}

async function markMeme(pos, sizeUsd) {
  const mint = pos.mint;
  if (!mint) return { sym: pos.sym, error: 'no mint stored on position' };
  try {
    // Sell the exact token amount the position holds, so the quote carries real impact.
    const sell = await jupQuote(mint, SOL_MINT, String(Math.floor(pos.qty)), 100);
    const outSol = Number(sell.outAmount) / LAMPORTS;
    const inUsd = await jupQuote(SOL_MINT, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', String(Math.floor(outSol * LAMPORTS)), 100)
      .then((q) => Number(q.outAmount) / 1e6)
      .catch(() => null);
    const price = inUsd ? inUsd / pos.qty : null;
    if (!Number.isFinite(price)) return { sym: pos.sym, error: 'quote produced no price' };
    return {
      sym: pos.sym,
      venue: 'jupiter',
      price,
      grossPct: (price / pos.entryPrice - 1) * 100,
      impactPct: pct((Number(sell.priceImpactPct) || 0) * 100),
      at: nowIso(),
    };
  } catch (e) {
    return { sym: pos.sym, error: 'jupiter: ' + e.message };
  }
}

// ---- decisions ------------------------------------------------------------------------------

function decideExit(pos, m, pol, peakPct) {
  if (m.error) return { action: 'HOLD', netPct: null, netUsd: null, why: 'no live price — ' + m.error };
  const heldHours = (Date.now() - Date.parse(pos.entryAt)) / HOUR;
  const cost = ROUND_TRIP[pos.kind] ?? ROUND_TRIP.major;
  const netPct = m.grossPct - cost;
  const netUsd = pos.sizeUsd * (netPct / 100);
  const peak = Math.max(Number.isFinite(peakPct) ? peakPct : netPct, netPct);

  if (netPct >= pol.takeProfitPct) return { action: 'SELL', netPct, netUsd, peak, why: `take profit ${netPct.toFixed(2)}%` };
  if (netPct <= -pol.stopLossPct) return { action: 'SELL', netPct, netUsd, peak, why: `stop loss ${netPct.toFixed(2)}%` };
  if (heldHours >= pol.maxHoldHours) return { action: 'SELL', netPct, netUsd, peak, why: `max hold ${heldHours.toFixed(1)}h` };
  // The "money on the table" rule: it was up, it is giving it back, take it.
  if (netUsd >= pol.minProfitUsd && peak >= pol.armProfitPct && peak - netPct >= pol.giveBackPct) {
    return { action: 'SELL', netPct, netUsd, peak, why: `capture: peaked +${peak.toFixed(2)}%, gave back ${(peak - netPct).toFixed(2)}%` };
  }
  return { action: 'HOLD', netPct, netUsd, peak, why: netUsd > 0 ? `holding +$${netUsd.toFixed(2)} net` : `holding ${netPct.toFixed(2)}% net` };
}

// ---- live flip scan -------------------------------------------------------------------------

// Rank venue-listed majors by the thesis the backtest pointed at: washed-out range position
// with rising participation. Live numbers, so no history has to accumulate first.
async function scanFlips(pol) {
  const rows = [];
  for (const sym of Object.keys(VENUE)) {
    if (sym === 'xrp' && VENUE[sym].kr === VENUE.ripple.kr) continue; // alias guard
    const live = await liveMajor(sym);
    if (live.error) {
      rows.push({ sym, error: live.error });
      continue;
    }
    const range = pct(live.rangePos);
    const chg = pct(live.chg24);
    const score = range === null ? null : Math.max(0, 100 - range) + Math.max(0, Math.min(30, -(chg ?? 0)));
    rows.push({
      sym,
      venue: live.venue,
      last: live.last,
      bid: live.bid,
      rangePos: range === null ? null : r2(range),
      chg24: chg === null ? null : r2(chg),
      vol24: live.vol24,
      flipScore: score === null ? null : r2(score),
      tradable: true,
    });
    await sleep(180); // stay inside Kraken's public budget
  }
  const ranked = rows.filter((x) => x.tradable && x.flipScore !== null).sort((a, b) => b.flipScore - a.flipScore);
  return { rows, ranked };
}

// ---- execution ------------------------------------------------------------------------------

function krakenSign(pathName, postData, secretB64) {
  const nonce = postData.get('nonce');
  const hash = crypto.createHash('sha256').update(nonce + postData.toString()).digest();
  const hmac = crypto.createHmac('sha512', Buffer.from(secretB64, 'base64'));
  hmac.update(Buffer.concat([Buffer.from(pathName), hash]));
  return hmac.digest('base64');
}

// Kraken requires a strictly increasing nonce per key. Date.now()*1000 can repeat inside one
// millisecond, so each call takes max(clock, last+1) — monotonic with no wrap, ever.
let _lastNonce = 0;
function nextNonce() {
  _lastNonce = Math.max(Date.now() * 1000, _lastNonce + 1);
  return String(_lastNonce);
}

async function krakenPrivate(method, params) {
  const key = process.env.KRAKEN_API_KEY;
  const secret = process.env.KRAKEN_API_SECRET;
  if (!key || !secret) throw new Error('KRAKEN_API_KEY / KRAKEN_API_SECRET not set');
  const urlPath = `/0/private/${method}`;
  const body = new URLSearchParams({ nonce: nextNonce(), ...params });
  const headers = {
    'API-Key': key,
    'API-Sign': krakenSign(urlPath, body, secret),
    'content-type': 'application/x-www-form-urlencoded',
  };
  const j = await httpJson('https://api.kraken.com' + urlPath, { method: 'POST', headers, body: body.toString() });
  if (j.error && j.error.length) throw new Error(j.error.join(','));
  return j.result;
}

// Every gate that must pass before real money moves. Returns the reason it refused, if any.
// `venue` is the venue the mark chose; it defaults to Kraken so older callers behave the same.
function liveGate(sym, orderUsd, pol, dayNet, venue = 'kraken') {
  if (process.env.TRADING_MODE !== 'live') return 'TRADING_MODE is not "live" (paper by default)';
  const tick = TICKER[sym];
  if (!tick || !venues.SYMBOLS[tick] || !venues.SYMBOLS[tick][venue]) return `no ${venue} market for "${sym}"`;
  const meta = venues.VENUE_META[venue];
  const missing = meta.keys.filter((k) => !process.env[k]);
  if (missing.length) return `${venue}: missing ${missing.join(' / ')} in env`;
  // The policy limits are named before the arming proof: a size or loss-cap refusal is about
  // this order, so it is reported whether or not the adapter has been proven. Both still refuse
  // before anything signs.
  if (orderUsd > pol.perTradeUsd * 3) return `order $${orderUsd.toFixed(2)} exceeds 3× per-trade cap`;
  if (dayNet <= -Math.abs(pol.dailyLossUsd)) return `daily loss cap $${pol.dailyLossUsd} reached`;
  if (!venues.PROVEN_ADAPTERS.has(venue)) return `${venue}: adapter unproven — no real call has succeeded yet (§46.4)`;
  return null;
}

async function executeSell(sym, pos, m, d, pol, dayNet, allowLive) {
  const orderUsd = pos.sizeUsd * (1 + (d.netPct || 0) / 100);
  const base = {
    at: nowIso(), sym, side: 'sell', kind: pos.kind,
    priceUsd: m.price, sizeUsd: orderUsd, qty: pos.qty,
    netPct: d.netPct, netUsd: d.netUsd, reason: d.why,
    entryAt: pos.entryAt, entryPrice: pos.entryPrice, venue: m.venue || null,
  };
  if (!allowLive) return { ...base, mode: 'paper' };

  // A meme is a Solana DEX trade, never an exchange order — refuse rather than guess.
  if (pos.kind === 'meme') return { ...base, mode: 'paper', liveRefused: 'memes trade on a Solana DEX (Jupiter), not an exchange order path' };

  const venue = m.venue || 'kraken';
  const refusal = liveGate(sym, orderUsd, pol, dayNet, venue);
  if (refusal) return { ...base, mode: 'paper', liveRefused: refusal };

  try {
    const res = await venues.placeMarketSell(venue, TICKER[sym], pos.qty);
    return { ...base, mode: 'live', venue: res.venue, txid: res.txid };
  } catch (e) {
    return { ...base, mode: 'paper', liveError: e.message };
  }
}

// ---- run ------------------------------------------------------------------------------------

function seedFromPaper() {
  const paper = readJson(F.paperState, { open: {} });
  const live = readJson(F.liveState, null);
  if (live) return { skipped: 'live book already exists', open: Object.keys(live.open || {}).length };
  const state = { open: {}, realizedUsd: 0, closed: 0, wins: 0, lastEntryAt: {}, seededAt: nowIso() };
  for (const [sym, pos] of Object.entries(paper.open || {})) {
    state.open[sym] = { ...pos, highWaterPct: 0 };
  }
  fs.mkdirSync(TD, { recursive: true });
  fs.writeFileSync(F.liveState, JSON.stringify(state, null, 2) + '\n');
  return { seeded: Object.keys(state.open).length };
}

async function run(opts = {}) {
  const pol = { ...DEFAULT_LIVE_POLICY, ...readJson(F.policy, {}) };
  if (opts.target) pol.targetDailyUsd = opts.target;
  const state = readJson(F.liveState, { open: {}, realizedUsd: 0, closed: 0, wins: 0, lastEntryAt: {} });
  const dayStart = Date.parse(nowIso()) - (Date.parse(nowIso()) % 86400e3);
  const dayNet = (state.fills || [])
    .filter((f) => Date.parse(f.at) >= dayStart)
    .reduce((a, f) => a + (Number(f.netUsd) || 0), 0);

  const marks = [];
  const decisions = [];
  const fills = [];
  const blockedOrders = [];
  // A dry run never signs, even if --live was also passed: the flag alone must not move money.
  const allowLive = !!opts.live && !opts.dryRun;

  for (const [sym, pos] of Object.entries(state.open || {})) {
    let m;
    if (pos.kind === 'meme') m = await markMeme({ ...pos, sym }, pol.perTradeUsd);
    else m = markMajor(pos, await liveMajor(sym));

    const d = decideExit(pos, m, pol, pos.highWaterPct);
    pos.highWaterPct = Math.max(Number(pos.highWaterPct) || 0, d.netPct ?? Number.NEGATIVE_INFINITY);
    if (pos.highWaterPct === -Infinity) pos.highWaterPct = 0;

    marks.push({ sym, kind: pos.kind, entryPrice: pos.entryPrice, price: m.price ?? null, netPct: d.netPct, netUsd: d.netUsd, peakPct: pos.highWaterPct, venue: m.venue || null, venueCount: m.venueCount ?? null, exitFeePct: m.exitFeePct ?? null, error: m.error || null });
    decisions.push({ sym, action: d.action, why: d.why, netPct: d.netPct, netUsd: d.netUsd });

    if (d.action === 'SELL') {
      const fill = await executeSell(sym, pos, m, d, pol, dayNet + fills.reduce((a, f) => a + (f.netUsd || 0), 0), allowLive);
      // In a live pass the position may only leave the book if the order actually filled.
      // A refused or failed live order means we still hold the asset — keep it and report it.
      if (allowLive && fill.mode !== 'live') {
        blockedOrders.push({ sym, why: fill.liveRefused || fill.liveError || 'live order did not fill', intended: fill });
        decisions[decisions.length - 1].action = 'SELL-BLOCKED';
        continue;
      }
      fills.push(fill);
      state.realizedUsd += fill.netUsd || 0;
      state.closed += 1;
      if ((fill.netUsd || 0) > 0) state.wins += 1;
      delete state.open[sym];
    }
  }

  const result = {
    at: nowIso(),
    mode: !opts.live ? 'paper' : allowLive ? 'live' : 'live-dry-run',
    marks,
    decisions,
    fills,
    blockedOrders,
    openCount: Object.keys(state.open).length,
    realizedUsd: state.realizedUsd,
    closed: state.closed,
    wins: state.wins,
    dayNetUsd: r2(dayNet + fills.reduce((a, f) => a + (f.netUsd || 0), 0)),
    targetDailyUsd: pol.targetDailyUsd,
    book: state, // final in-memory book, used for the printed report; stripped from --json
  };

  if (opts.scan) result.scan = await scanFlips(pol);

  if (!opts.dryRun) {
    fs.mkdirSync(TD, { recursive: true });
    if (fills.length) fs.appendFileSync(F.ledger, fills.map((x) => JSON.stringify(x)).join('\n') + '\n');
    state.fills = [...(state.fills || []), ...fills].slice(-500);
    state.updatedAt = nowIso();
    fs.writeFileSync(F.liveState, JSON.stringify(state, null, 2) + '\n');
    if (result.scan) fs.writeFileSync(F.scan, JSON.stringify(result.scan, null, 2) + '\n');
  } else {
    // A dry run must not mutate the book it just read.
    for (const [sym, pos] of Object.entries(state.open || {})) {
      const m = marks.find((x) => x.sym === sym);
      if (m) pos.highWaterPct = m.peakPct;
    }
  }
  return result;
}

// ---- daily target report --------------------------------------------------------------------

function dailyReport(state, pol, extraFills = []) {
  const today = nowIso().slice(0, 10);
  // This pass's fills may not be on the persisted book yet (dry runs never write), so they are
  // merged in explicitly — the report must describe the pass that just happened.
  const all = [...(state.fills || []), ...extraFills];
  const fills = all.filter((f) => String(f.at).slice(0, 10) === today);
  const realized = fills.reduce((a, f) => a + (Number(f.netUsd) || 0), 0);
  const wins = fills.filter((f) => (Number(f.netUsd) || 0) > 0).length;
  const losses = fills.filter((f) => (Number(f.netUsd) || 0) < 0).length;
  const target = pol.targetDailyUsd;
  const remaining = Math.max(0, target - realized);
  // Capital math. Turnover needed = profit / edge. Edge is measured from this book when it has
  // enough closed trades; otherwise it is honestly unknown and no projection is invented.
  const perTurnEdgePct = fills.length >= 5 ? (realized / Math.max(1, fills.length)) / pol.perTradeUsd * 100 : null;
  const turnsPerDay = 24 / Math.max(1, pol.maxHoldHours * 0.5); // rough: half the max hold per turn
  const turnoverNeeded = perTurnEdgePct && perTurnEdgePct > 0 ? remaining / (perTurnEdgePct / 100) : null;
  const capitalNeeded = turnoverNeeded ? turnoverNeeded / turnsPerDay : null;
  return {
    date: today, realizedUsd: r2(realized), targetUsd: target, remainingUsd: r2(remaining),
    progressPct: target > 0 ? r2((realized / target) * 100) : null,
    fills: fills.length, wins, losses,
    perTurnEdgePct: perTurnEdgePct === null ? null : r2(perTurnEdgePct),
    capitalNeededUsd: capitalNeeded === null ? null : Math.round(capitalNeeded),
    note: perTurnEdgePct === null ? 'edge unknown — fewer than 5 closed fills, no projection invented' : null,
  };
}

// ---- report printing ------------------------------------------------------------------------

function print(r, pol) {
  const t = [];
  t.push(`Trade pass ${r.at} — ${r.mode} · ${r.openCount} open · realized $${Number(r.realizedUsd).toFixed(2)} · ${r.closed} closed / ${r.wins} won`);
  t.push(`Today net $${r.dayNetUsd ?? 0} vs target $${r.targetDailyUsd}`);

  if (r.marks.length) {
    t.push('\nMarks (live book)');
    for (const m of r.marks) {
      if (m.error) { t.push(`  ${String(m.sym).padEnd(12)} NO LIVE PRICE — ${m.error}`); continue; }
      const sign = (m.netPct ?? 0) >= 0 ? '+' : '';
      const ofVenues = m.venueCount ? ` of ${m.venueCount}` : '';
      t.push(`  ${String(m.sym).padEnd(12)} $${Number(m.price).toPrecision(6)} ${String(m.venue).padEnd(10)}${ofVenues} net ${sign}${(m.netPct ?? 0).toFixed(2)}% ($${(m.netUsd ?? 0).toFixed(2)}) · peak ${(m.peakPct ?? 0).toFixed(2)}%`);
    }
  } else t.push('\nMarks: no open positions');

  if (r.decisions.length) {
    t.push('\nDecisions');
    for (const d of r.decisions) t.push(`  ${d.action.padEnd(4)} ${String(d.sym).padEnd(12)} ${d.why}`);
  }

  if (r.fills.length) {
    t.push('\nFills');
    for (const f of r.fills) {
      const tag = f.mode === 'live' ? `LIVE ${f.txid || ''}` : f.liveRefused ? `paper (live refused: ${f.liveRefused})` : 'paper';
      t.push(`  sell ${String(f.sym).padEnd(10)} $${Number(f.priceUsd).toPrecision(6)} net ${(f.netPct ?? 0).toFixed(2)}% ($${(f.netUsd ?? 0).toFixed(2)}) · ${tag} · ${f.reason}`);
    }
  } else t.push('\nFills: none');

  if (r.blockedOrders && r.blockedOrders.length) {
    t.push('\nBlocked live orders (position kept)');
    for (const b of r.blockedOrders) t.push(`  ${String(b.sym).padEnd(10)} ${b.why}`);
  }

  if (r.scan && r.scan.ranked) {
    t.push('\nFlip candidates (live 24h features — washed-out range + participation)');
    for (const c of r.scan.ranked.slice(0, 10)) {
      t.push(`  ${c.sym.padEnd(14)} score ${String(c.flipScore).padStart(6)} · range ${String(c.rangePos).padStart(5)}% · 24h ${String(c.chg24).padStart(7)}% · ${c.venue}`);
    }
    const errs = r.scan.rows.filter((x) => x.error).length;
    if (errs) t.push(`  (${errs} venues returned no data)`);
  }

  const rep = dailyReport(r.book || {}, pol, r.fills || []);
  t.push(`\nDaily target: $${rep.realizedUsd} of $${rep.targetUsd} (${rep.progressPct ?? 0}%) · ${rep.fills} fills / ${rep.wins} won / ${rep.losses} lost`);
  if (rep.capitalNeededUsd !== null) t.push(`  → to close the gap at today's measured edge (${rep.perTurnEdgePct}%/turn): ~$${rep.capitalNeededUsd.toLocaleString()} deployed`);
  else if (rep.note) t.push(`  → ${rep.note}`);

  t.push('\nPaper unless TRADING_MODE=live + that venue\'s key + a proven adapter + --live. No key, no order otherwise.');
  return t.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = {
    dryRun: argv.includes('--dry-run'),
    json: argv.includes('--json'),
    scan: argv.includes('--scan'),
    live: argv.includes('--live'),
    seed: argv.includes('--seed'),
    report: argv.includes('--report'),
    target: (() => {
      const i = argv.indexOf('--target');
      return i >= 0 ? Number(argv[i + 1]) : null;
    })(),
  };

  if (flags.seed) {
    const s = seedFromPaper();
    // Keep the seed line off stdout when the caller asked for machine output of the pass.
    if (flags.json) process.stderr.write(JSON.stringify(s) + '\n');
    else console.log(JSON.stringify(s));
  }

  const pol = { ...DEFAULT_LIVE_POLICY, ...readJson(F.policy, {}) };
  if (flags.target) pol.targetDailyUsd = flags.target;
  const state = readJson(F.liveState, { open: {}, realizedUsd: 0, closed: 0, wins: 0, lastEntryAt: {}, fills: [] });

  if (flags.report) {
    const rep = dailyReport(state, pol);
    console.log(flags.json ? JSON.stringify(rep, null, 2) : `Daily target ${rep.date}: $${rep.realizedUsd} of $${rep.targetUsd} (${rep.progressPct ?? 0}%)${rep.note ? ' — ' + rep.note : ''}`);
    return;
  }

  const r = await run({ ...flags });
  const { book, ...serializable } = r; // the book is an internal handle, not API output
  if (flags.json) process.stdout.write(JSON.stringify(serializable, null, 2) + '\n');
  else process.stdout.write(print(r, pol) + '\n');
}

if (require.main === module) {
  main().catch((e) => {
    console.error('trade-live failed:', e.message);
    process.exit(1);
  });
}

module.exports = { run, decideExit, scanFlips, liveMajor, liveGate, VENUE, ROUND_TRIP, DEFAULT_LIVE_POLICY };
