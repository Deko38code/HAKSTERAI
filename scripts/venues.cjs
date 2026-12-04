#!/usr/bin/env node
'use strict';
/*
 * venues.cjs — one venue layer for every exchange we can reach, so the bot is not tied to
 * Kraken alone.
 *
 * Two halves, deliberately separated:
 *
 *   PUBLIC (always on, no keys):  read a live bid/ask/last book for a symbol on every venue
 *                                 that lists it, normalise USDT pairs to USD, and rank the
 *                                 venues by what a SELL would actually net after that venue's
 *                                 taker fee. This is "best execution" — selling on the venue
 *                                 with the richest bid is free money versus selling blind.
 *
 *   PRIVATE (gated, inert without keys): a per-venue market-sell adapter. Each refuses unless
 *                                 its own key pair is in env AND the adapter has been proven
 *                                 with one real call. An unproven adapter is reported as
 *                                 unproven, never counted as a usable lane (CLAUDE.md §46.4).
 *
 * No key is read here except to sign a request inside placeMarketSell(); nothing prints a key,
 * a signature or a secret (§9, §23, §31).
 *
 *   node scripts/venues.cjs --best BTC ETH SOL   live cross-venue book + best sell venue
 *   node scripts/venues.cjs --best --json
 *   node scripts/venues.cjs --adapters           which live adapters are armed/proven
 *   node scripts/venues.cjs --dex                keyless DEX quotes (Jupiter/Solana, KyberSwap/Base)
 *   node scripts/venues.cjs --prove alpaca --yes  one tiny PAPER order to prove the request path
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const nowIso = () => new Date().toISOString();
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);

// ---- venue metadata -------------------------------------------------------------------------

// feePct = the venue's LOWEST published taker tier, as a fraction of notional. A higher account
// tier can only reduce it, so every comparison built on this is conservative. Confirm the live
// tier per account before trusting a thin edge.
const VENUE_META = {
  kraken: { quote: 'USD', feePct: 0.26, keys: ['KRAKEN_API_KEY', 'KRAKEN_API_SECRET'], auth: 'hmac-sha512' },
  coinbase: { quote: 'USD', feePct: 0.6, keys: ['COINBASE_CDP_KEY_NAME', 'COINBASE_CDP_PRIVATE_KEY'], auth: 'cdp-jwt-es256' },
  binanceus: { quote: 'USDT', feePct: 0.1, keys: ['BINANCEUS_API_KEY', 'BINANCEUS_API_SECRET'], auth: 'hmac-sha256' },
  gemini: { quote: 'USD', feePct: 0.4, keys: ['GEMINI_EXCHANGE_KEY', 'GEMINI_EXCHANGE_SECRET'], auth: 'hmac-sha384' },
  bitstamp: { quote: 'USD', feePct: 0.2, keys: ['BITSTAMP_API_KEY', 'BITSTAMP_API_SECRET'], auth: 'hmac-sha256' },
  // The global Crypto.com Exchange is not the US product (Crypto.com | US has no Exchange API),
  // so its book is readable here but it is never an order venue for this account.
  cryptocom: { quote: 'USDT', feePct: 0.075, keys: ['CRYPTOCOM_API_KEY', 'CRYPTOCOM_API_SECRET'], auth: 'hmac-sha256', exec: 'geo-restricted' },

  // --- added 2026-12-04: widen price discovery beyond Kraken/Coinbase ---------------------
  // `exec` is the order path this box may actually use:
  //   (absent)         gate as before — mode + keys + a proven live call
  //   'geo-restricted' market data only: the venue does not accept US retail accounts, so it is
  //                    here to make the book honest, never to place an order (§15, §49)
  //   'dex'            non-custodial aggregator: an "order" is a wallet signature, not an API key
  okx:      { quote: 'USDT', feePct: 0.10, keys: ['OKX_API_KEY', 'OKX_API_SECRET', 'OKX_API_PASSPHRASE'], auth: 'hmac-sha256', exec: 'geo-restricted' },
  kucoin:   { quote: 'USDT', feePct: 0.10, keys: ['KUCOIN_API_KEY', 'KUCOIN_API_SECRET', 'KUCOIN_API_PASSPHRASE'], auth: 'hmac-sha256', exec: 'geo-restricted' },
  mexc:     { quote: 'USDT', feePct: 0.05, keys: ['MEXC_API_KEY', 'MEXC_API_SECRET'], auth: 'hmac-sha256', exec: 'geo-restricted' },
  gateio:   { quote: 'USDT', feePct: 0.20, keys: ['GATEIO_API_KEY', 'GATEIO_API_SECRET'], auth: 'hmac-sha256', exec: 'geo-restricted' },
  bitget:   { quote: 'USDT', feePct: 0.10, keys: ['BITGET_API_KEY', 'BITGET_API_SECRET', 'BITGET_API_PASSPHRASE'], auth: 'hmac-sha256', exec: 'geo-restricted' },
  bitfinex: { quote: 'USD',  feePct: 0.20, keys: ['BITFINEX_API_KEY', 'BITFINEX_API_SECRET'], auth: 'hmac-sha256', exec: 'geo-restricted' },
  // Alpaca is a US broker: crypto quotes AND a real paper-trading endpoint, US-legal both ends.
  alpaca:   { quote: 'USD',  feePct: 0.25, keys: ['ALPACA_API_KEY', 'ALPACA_API_SECRET'], auth: 'header-keys', exec: 'us', paper: true },
  // DEX aggregators quote a SIZE, not a book. Keyless, non-custodial, no account.
  jupiter:  { quote: 'USD',  feePct: 0.10, keys: [], auth: 'none', exec: 'dex' },
  kyberswap:{ quote: 'USD',  feePct: 0.10, keys: [], auth: 'none', exec: 'dex' },
};

// symbol -> that venue's product id. A venue absent from a row does not list the asset.
const SYMBOLS = {
  BTC: { kraken: 'XXBTZUSD', coinbase: 'BTC-USD', binanceus: 'BTCUSDT', gemini: 'btcusd', bitstamp: 'btcusd', cryptocom: 'BTC_USDT' },
  ETH: { kraken: 'XETHZUSD', coinbase: 'ETH-USD', binanceus: 'ETHUSDT', gemini: 'ethusd', bitstamp: 'ethusd', cryptocom: 'ETH_USDT' },
  SOL: { kraken: 'SOLUSD', coinbase: 'SOL-USD', binanceus: 'SOLUSDT', gemini: 'solusd', bitstamp: 'solusd', cryptocom: 'SOL_USDT' },
  XRP: { kraken: 'XRPUSD', coinbase: 'XRP-USD', binanceus: 'XRPUSDT', gemini: 'xrpusd', bitstamp: 'xrpusd', cryptocom: 'XRP_USDT' },
  ADA: { kraken: 'ADAUSD', coinbase: 'ADA-USD', binanceus: 'ADAUSDT', bitstamp: 'adausd', cryptocom: 'ADA_USDT' },
  AVAX: { kraken: 'AVAXUSD', coinbase: 'AVAX-USD', binanceus: 'AVAXUSDT', bitstamp: 'avaxusd', cryptocom: 'AVAX_USDT' },
  LINK: { kraken: 'LINKUSD', coinbase: 'LINK-USD', binanceus: 'LINKUSDT', gemini: 'linkusd', bitstamp: 'linkusd', cryptocom: 'LINK_USDT' },
  DOT: { kraken: 'DOTUSD', coinbase: 'DOT-USD', binanceus: 'DOTUSDT', bitstamp: 'dotusd', cryptocom: 'DOT_USDT' },
  ATOM: { kraken: 'ATOMUSD', coinbase: 'ATOM-USD', binanceus: 'ATOMUSDT', bitstamp: 'atomusd', cryptocom: 'ATOM_USDT' },
  ALGO: { kraken: 'ALGOUSD', coinbase: 'ALGO-USD', binanceus: 'ALGOUSDT', cryptocom: 'ALGO_USDT' },
  XTZ: { kraken: 'XTZUSD', coinbase: 'XTZ-USD', binanceus: 'XTZUSDT', bitstamp: 'xtzusd', cryptocom: 'XTZ_USDT' },
  ETC: { kraken: 'ETCUSD', coinbase: 'ETC-USD', binanceus: 'ETCUSDT', bitstamp: 'etcusd', cryptocom: 'ETC_USDT' },
  LTC: { kraken: 'LTCUSD', coinbase: 'LTC-USD', binanceus: 'LTCUSDT', gemini: 'ltcusd', bitstamp: 'ltcusd', cryptocom: 'LTC_USDT' },
  BCH: { kraken: 'BCHUSD', coinbase: 'BCH-USD', binanceus: 'BCHUSDT', bitstamp: 'bchusd', cryptocom: 'BCH_USDT' },
  XMR: { kraken: 'XXMRZUSD' }, // Kraken is the only major that lists Monero
};

// Product ids for the venues added 2026-12-04, built from the venue's own naming convention.
// A venue is tried for a symbol if it has an explicit id above or a template here; a venue that
// does not actually list the asset answers with an error, and is reported rather than dropped as
// though it had priced it.
const TEMPLATES = {
  okx: (s) => `${s}-USDT`,
  kucoin: (s) => `${s}-USDT`,
  mexc: (s) => `${s}USDT`,
  gateio: (s) => `${s}_USDT`,
  bitget: (s) => `${s}USDT`,
  bitfinex: (s) => `t${s}USD`,
  alpaca: (s) => `${s}/USD`,
};

const DEX_VENUES = ['jupiter', 'kyberswap'];

function productId(venue, sym) {
  const explicit = SYMBOLS[sym] && SYMBOLS[sym][venue];
  if (explicit) return explicit;
  if (VENUE_META[venue] && VENUE_META[venue].exec === 'dex') return null;
  const t = TEMPLATES[venue];
  return t ? t(sym) : null;
}

// Every venue that could quote this symbol: explicit ids plus the templated venues.
function venuesFor(sym) {
  const set = new Set(Object.keys(SYMBOLS[sym] || {}));
  for (const v of Object.keys(TEMPLATES)) set.add(v);
  return [...set].filter((v) => !!productId(v, sym));
}

// Adapters whose live order path has NOT been proven with one real call are marked unproven.
// A venue that is not proven cannot be used for a live order, however good its public book.
// Proof is recorded on disk, so it survives this process (§46.4 — a lane claimed as redundancy
// only after a real round-trip succeeded and was recorded).
const TD = path.join(__dirname, '..', 'server', 'data', 'trading');
// A probe may point the proof ledger at a throwaway file: proof means a real call actually
// succeeded, so a test must never write a false entry into the real ledger (§46.4).
const PROOF_FILE = process.env.TRADING_PROOF_FILE
  ? path.resolve(process.env.TRADING_PROOF_FILE)
  : path.join(TD, 'proven-adapters.json');

function loadProof() {
  try { return JSON.parse(fs.readFileSync(PROOF_FILE, 'utf8')); } catch { return {}; }
}

const PROVEN_ADAPTERS = new Set(loadProof().live || []);
const PAPER_PROVEN = new Set(loadProof().paper || []);

function markProven(venue, mode, note) {
  const p = loadProof();
  const kind = mode === 'live' ? 'live' : 'paper';
  p[kind] = Array.from(new Set([...(p[kind] || []), venue]));
  p[venue] = { mode: kind, note: note || null, at: nowIso() };
  fs.mkdirSync(path.dirname(PROOF_FILE), { recursive: true });
  fs.writeFileSync(PROOF_FILE, JSON.stringify(p, null, 2));
  (kind === 'live' ? PROVEN_ADAPTERS : PAPER_PROVEN).add(venue);
  return p[venue];
}

// ---- http -----------------------------------------------------------------------------------

function httpJson(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), opts.timeoutMs || 12000);
  return fetch(url, {
    method: opts.method || 'GET',
    signal: ctl.signal,
    headers: { accept: 'application/json', ...(opts.headers || {}) },
    body: opts.body,
  })
    .then(async (res) => {
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* some venues answer empty on error */ }
      if (!res.ok) throw new Error('HTTP ' + res.status + (j && j.msg ? ' ' + j.msg : ''));
      if (j === null) throw new Error('non-JSON response');
      return j;
    })
    .finally(() => clearTimeout(t));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- USDT basis -----------------------------------------------------------------------------

// Binance.US and Crypto.com quote in USDT. USDT trades slightly under $1 (measured 0.99833 on
// 2026-12-04), so a raw USDT-vs-USD comparison invents ~0.17% of arb that does not exist. Every
// USDT quote is multiplied by this basis before it is compared to a USD quote.
let _usdtBasis = null;
let _usdtBasisAt = 0;
const USDT_BASIS_TTL_MS = 60e3;

async function usdtUsd(force = false) {
  if (!force && _usdtBasis && Date.now() - _usdtBasisAt < USDT_BASIS_TTL_MS) return _usdtBasis;
  let basis = null;
  try {
    const j = await httpJson('https://api.kraken.com/0/public/Ticker?pair=USDTZUSD');
    const r = Object.values(j.result || {})[0];
    if (r) basis = Number(r.c[0]);
  } catch { /* fall through to Coinbase */ }
  if (!Number.isFinite(basis) || basis <= 0) {
    try {
      const j = await httpJson('https://api.exchange.coinbase.com/products/USDT-USD/ticker');
      basis = Number(j.price);
    } catch { /* leave null */ }
  }
  if (!Number.isFinite(basis) || basis <= 0) throw new Error('USDT/USD basis unavailable — refusing to compare USDT and USD quotes');
  _usdtBasis = basis;
  _usdtBasisAt = Date.now();
  return basis;
}

// ---- public books ---------------------------------------------------------------------------

async function krakenBook(pair) {
  const j = await httpJson(`https://api.kraken.com/0/public/Ticker?pair=${pair}`);
  if (j.error && j.error.length) throw new Error(j.error.join(','));
  const r = Object.values(j.result || {})[0];
  if (!r) throw new Error('no result');
  const bid = Number(r.b[0]);
  const ask = Number(r.a[0]);
  const last = Number(r.c[0]);
  const hi24 = Number(r.h[1]);
  const lo24 = Number(r.l[1]);
  const vwap24 = Number(r.p[1]);
  return { bid, ask, last, hi24, lo24, vwap24, vol24: Number(r.v[1]), chg24: vwap24 > 0 ? (last / vwap24 - 1) * 100 : null, rangePos: hi24 > lo24 ? ((last - lo24) / (hi24 - lo24)) * 100 : null };
}

async function coinbaseBook(product) {
  const j = await httpJson(`https://api.exchange.coinbase.com/products/${product}/ticker`);
  return { bid: Number(j.bid), ask: Number(j.ask), last: Number(j.price), vol24: Number(j.volume), chg24: null, rangePos: null };
}

async function binanceusBook(symbol) {
  // 24hr gives bid/ask/last plus the 24h change in one call.
  const j = await httpJson(`https://api.binance.us/api/v3/ticker/24hr?symbol=${symbol}`);
  const last = Number(j.lastPrice);
  const hi = Number(j.highPrice);
  const lo = Number(j.lowPrice);
  return {
    bid: Number(j.bidPrice), ask: Number(j.askPrice), last,
    hi24: hi, lo24: lo, vol24: Number(j.quoteVolume),
    chg24: Number(j.priceChangePercent),
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null,
  };
}

async function geminiBook(symbol) {
  const j = await httpJson(`https://api.gemini.com/v1/pubticker/${symbol}`);
  return { bid: Number(j.bid), ask: Number(j.ask), last: Number(j.last), vol24: Number(j.volume && j.volume.USD) || null, chg24: null, rangePos: null };
}

async function bitstampBook(pair) {
  const j = await httpJson(`https://www.bitstamp.net/api/v2/ticker/${pair}/`);
  const last = Number(j.last);
  const hi = Number(j.high);
  const lo = Number(j.low);
  return {
    bid: Number(j.bid), ask: Number(j.ask), last, hi24: hi, lo24: lo,
    vol24: Number(j.volume), vwap24: Number(j.vwap),
    chg24: Number(j.open) > 0 ? (last / Number(j.open) - 1) * 100 : null,
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null,
  };
}

async function cryptocomBook(instrument) {
  const j = await httpJson(`https://api.crypto.com/exchange/v1/public/get-tickers?instrument_name=${instrument}`);
  if (j.code !== 0) throw new Error(j.message || 'crypto.com error ' + j.code);
  const d = (j.result && j.result.data && j.result.data[0]) || null;
  if (!d) throw new Error('no result');
  const last = Number(d.a);
  const hi = Number(d.h);
  const lo = Number(d.l);
  // crypto.com publishes the best bid/ask in `b` and `k`.
  return {
    bid: Number(d.b), ask: Number(d.k), last, hi24: hi, lo24: lo,
    vol24: Number(d.vv), chg24: Number(d.c) || null,
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null,
  };
}

async function okxBook(instId) {
  const j = await httpJson(`https://www.okx.com/api/v5/market/ticker?instId=${instId}`);
  if (j.code !== '0') throw new Error(j.msg || 'okx error ' + j.code);
  const d = (j.data && j.data[0]) || null;
  if (!d) throw new Error('no result');
  const last = Number(d.last), hi = Number(d.high24h), lo = Number(d.low24h), open = Number(d.open24h);
  return { bid: Number(d.bidPx), ask: Number(d.askPx), last, hi24: hi, lo24: lo, vol24: Number(d.volCcy24h),
    chg24: open > 0 ? (last / open - 1) * 100 : null,
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null };
}

async function kucoinBook(symbol) {
  const [l1, st] = await Promise.all([
    httpJson(`https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=${symbol}`),
    httpJson(`https://api.kucoin.com/api/v1/market/stats?symbol=${symbol}`).catch(() => null),
  ]);
  if (l1.code !== '200000' || !l1.data) throw new Error(l1.msg || 'kucoin ' + l1.code);
  const d = l1.data, s = (st && st.data) || {};
  const hi = Number(s.high), lo = Number(s.low), last = Number(d.price);
  return { bid: Number(d.bestBid), ask: Number(d.bestAsk), last, hi24: hi, lo24: lo,
    vol24: Number(s.volValue) || null,
    chg24: Number.isFinite(Number(s.changeRate)) ? Number(s.changeRate) * 100 : null,
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null };
}

async function mexcBook(symbol) {
  const j = await httpJson(`https://api.mexc.com/api/v3/ticker/24hr?symbol=${symbol}`);
  const last = Number(j.lastPrice), hi = Number(j.highPrice), lo = Number(j.lowPrice);
  return { bid: Number(j.bidPrice), ask: Number(j.askPrice), last, hi24: hi, lo24: lo,
    vol24: Number(j.quoteVolume), chg24: Number(j.priceChangePercent),
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null };
}

async function gateioBook(pair) {
  const j = await httpJson(`https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${pair}`);
  const d = (Array.isArray(j) && j[0]) || null;
  if (!d) throw new Error('no result');
  const last = Number(d.last), hi = Number(d.high_24h), lo = Number(d.low_24h);
  return { bid: Number(d.highest_bid), ask: Number(d.lowest_ask), last, hi24: hi, lo24: lo,
    vol24: Number(d.quote_volume), chg24: Number(d.change_percentage),
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null };
}

async function bitgetBook(symbol) {
  const j = await httpJson(`https://api.bitget.com/api/v2/spot/market/tickers?symbol=${symbol}`);
  if (j.code !== '00000') throw new Error(j.msg || 'bitget ' + j.code);
  const d = (j.data && j.data[0]) || null;
  if (!d) throw new Error('no result');
  const last = Number(d.lastPr), hi = Number(d.high24h), lo = Number(d.low24h), open = Number(d.open);
  return { bid: Number(d.bidPr), ask: Number(d.askPr), last, hi24: hi, lo24: lo,
    vol24: Number(d.quoteVolume),
    chg24: open > 0 ? (last / open - 1) * 100 : null,
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null };
}

async function bitfinexBook(pair) {
  const j = await httpJson(`https://api-pub.bitfinex.com/v2/ticker/${pair}`);
  if (!Array.isArray(j)) throw new Error('unexpected bitfinex payload');
  const bid = Number(j[0]), ask = Number(j[2]), rel = Number(j[5]), last = Number(j[6]);
  const vol = Number(j[7]), hi = Number(j[8]), lo = Number(j[9]);
  return { bid, ask, last, hi24: hi, lo24: lo, vol24: Number.isFinite(vol) ? vol : null,
    chg24: Number.isFinite(rel) ? rel * 100 : null,
    rangePos: hi > lo ? ((last - lo) / (hi - lo)) * 100 : null };
}

async function alpacaBook(symbol) {
  const enc = encodeURIComponent(symbol);
  const [q, b] = await Promise.all([
    httpJson(`https://data.alpaca.markets/v1beta3/crypto/us/latest/quotes?symbols=${enc}`),
    httpJson(`https://data.alpaca.markets/v1beta3/crypto/us/latest/bars?symbols=${enc}`).catch(() => null),
  ]);
  const quote = q.quotes && q.quotes[symbol];
  if (!quote) throw new Error('no quote');
  const bar = b && b.bars && b.bars[symbol];
  const last = bar ? Number(bar.c) : Number(quote.bp);
  const hi = bar ? Number(bar.h) : null, lo = bar ? Number(bar.l) : null;
  return { bid: Number(quote.bp), ask: Number(quote.ap), last, hi24: hi, lo24: lo,
    vol24: bar ? Number(bar.v) : null,
    chg24: bar && Number(bar.o) > 0 ? (Number(bar.c) / Number(bar.o) - 1) * 100 : null,
    rangePos: bar && hi > lo ? ((Number(bar.c) - lo) / (hi - lo)) * 100 : null };
}

const READERS = {
  kraken: krakenBook, coinbase: coinbaseBook, binanceus: binanceusBook,
  gemini: geminiBook, bitstamp: bitstampBook, cryptocom: cryptocomBook,
  okx: okxBook, kucoin: kucoinBook, mexc: mexcBook, gateio: gateioBook,
  bitget: bitgetBook, bitfinex: bitfinexBook, alpaca: alpacaBook,
};

// One venue's live book for one symbol, with the quote normalised to USD.
async function book(venue, sym) {
  const meta = VENUE_META[venue];
  if (!meta) throw new Error(`unknown venue "${venue}"`);
  if (meta.exec === 'dex') throw new Error(`${venue} quotes by size, not a book — use quote(venue, from, to, amountIn)`);
  const pid = productId(venue, sym);
  if (!pid) throw new Error(`${venue} does not list ${sym}`);
  const raw = await READERS[venue](pid);
  const basis = meta.quote === 'USDT' ? await usdtUsd() : 1;
  return {
    venue, sym, quote: meta.quote, basis: r4(basis),
    bid: raw.bid, ask: raw.ask, last: raw.last,
    bidUsd: raw.bid * basis, askUsd: raw.ask * basis,
    chg24: Number.isFinite(raw.chg24) ? raw.chg24 : null,
    rangePos: Number.isFinite(raw.rangePos) ? raw.rangePos : null,
    vol24: Number.isFinite(raw.vol24) ? raw.vol24 : null,
    feePct: meta.feePct,
    exec: meta.exec || 'us',
    // false for a geo-restricted or DEX venue: readable, never orderable from this account.
    executable: (meta.exec || 'us') === 'us',
    // What selling one unit actually nets, in USD, after this venue's taker fee.
    netBidUsd: raw.bid * basis * (1 - meta.feePct / 100),
  };
}

// Every venue that lists the symbol, in parallel. A failing venue is reported, not fatal.
async function bookAll(sym) {
  const venues = venuesFor(sym);
  const settled = await Promise.all(
    venues.map((v) => book(v, sym).then((b) => ({ ok: true, b })).catch((e) => ({ ok: false, venue: v, error: e.message })))
  );
  const books = settled.filter((s) => s.ok).map((s) => s.b);
  const errors = settled.filter((s) => !s.ok).map((s) => ({ venue: s.venue, error: s.error }));
  const best = books.slice().sort((a, b) => b.netBidUsd - a.netBidUsd)[0] || null;
  const worst = books.slice().sort((a, b) => a.netBidUsd - b.netBidUsd)[0] || null;
  // The same ranking restricted to venues this account can actually place an order on. The wide
  // book is price discovery; only this one is executable (§46.1).
  const usable = books.filter((b) => b.executable);
  const bestExecutable = usable.slice().sort((a, b) => b.netBidUsd - a.netBidUsd)[0] || null;
  return {
    sym,
    books,
    errors,
    best,
    worst,
    bestExecutable,
    // Spread between the best and worst net bid, in percent of the worst. Positive means the
    // venue you sell on matters; it is only tradable if you can hold the asset there.
    venueSpreadPct: best && worst && worst.netBidUsd > 0 ? (best.netBidUsd / worst.netBidUsd - 1) * 100 : null,
    at: nowIso(),
  };
}

// Best venue to SELL on for a symbol, by net proceeds. Null when no venue answered.
async function bestSellVenue(sym) {
  const all = await bookAll(sym);
  return all.best ? { ...all.best, spreadPct: r4(all.venueSpreadPct), competitors: all.books.length } : null;
}

// ---- DEX aggregators (keyless, quote only) --------------------------------------------------

// Canonical chain tokens, so a quote is a SIZE on a real route rather than a price guess.
const DEX_TOKENS = {
  SOL:  { jupiter: 'So11111111111111111111111111111111111111112' },
  USDC: { jupiter: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', kyberswap: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
  ETH:  { kyberswap: '0x4200000000000000000000000000000000000006' }, // WETH on Base
  WETH: { kyberswap: '0x4200000000000000000000000000000000000006' },
};

// amountIn is in the chain's base units (lamports on Solana, wei on EVM).
// What a swap would actually return at this size — fees and price impact included by the router.
async function quote(venue, fromSym, toSym, amountIn) {
  if (venue === 'jupiter') {
    const a = DEX_TOKENS[fromSym] && DEX_TOKENS[fromSym].jupiter;
    const b = DEX_TOKENS[toSym] && DEX_TOKENS[toSym].jupiter;
    if (!a || !b) throw new Error(`jupiter: no mint mapped for ${!a ? fromSym : toSym}`);
    const j = await httpJson(`https://api.jup.ag/swap/v2/order?inputMint=${a}&outputMint=${b}&amount=${amountIn}&slippageBps=50`);
    return {
      venue, chain: 'solana', from: fromSym, to: toSym,
      amountIn: String(amountIn), amountOut: String(j.outAmount),
      feeBps: Number.isFinite(Number(j.feeBps)) ? Number(j.feeBps) : null,
      priceImpactPct: Number(j.priceImpactPct) || 0,
      requestId: j.requestId || null, at: nowIso(),
    };
  }
  if (venue === 'kyberswap') {
    const a = DEX_TOKENS[fromSym] && DEX_TOKENS[fromSym].kyberswap;
    const b = DEX_TOKENS[toSym] && DEX_TOKENS[toSym].kyberswap;
    if (!a || !b) throw new Error(`kyberswap: no token mapped for ${!a ? fromSym : toSym}`);
    const j = await httpJson(`https://aggregator-api.kyberswap.com/base/api/v1/routes?tokenIn=${a}&tokenOut=${b}&amountIn=${amountIn}`);
    if (j.code !== 0) throw new Error(j.message || 'kyberswap ' + j.code);
    const s = j.data.routeSummary;
    return {
      venue, chain: 'base', from: fromSym, to: toSym,
      amountIn: s.amountIn, amountOut: s.amountOut,
      amountInUsd: r4(Number(s.amountInUsd)), amountOutUsd: r4(Number(s.amountOutUsd)),
      gasUsd: r4(Number(s.gasUsd)), at: nowIso(),
    };
  }
  throw new Error(`unknown dex venue "${venue}"`);
}

// ---- private: per-venue market sell ---------------------------------------------------------

function requireKeys(venue) {
  const meta = VENUE_META[venue];
  if (!meta) throw new Error(`unknown venue "${venue}"`);
  const missing = meta.keys.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`${venue}: missing ${missing.join(' / ')} in env`);
  return meta.keys.map((k) => process.env[k]);
}

// A venue that cannot be ordered on at all, whatever the mode or the keys. Returns the reason,
// or null when the venue has a real US order path. Kept separate so a caller can explain "this
// venue is data only" before it explains "you are not armed".
function surfaceRefusal(venue) {
  const meta = VENUE_META[venue];
  if (!meta) return `unknown venue "${venue}"`;
  if (meta.exec === 'geo-restricted') return `${venue}: market data only — it does not accept US retail accounts, so it widens the book and never places an order (add another US-legal venue for execution)`;
  if (meta.exec === 'dex') return `${venue}: non-custodial aggregator — an order there is a wallet signature, not an exchange API call; use the wallet path`;
  return null;
}

function assertArmed(venue) {
  // Independent gates: the venue's exec surface, the mode, the keys, and a proven adapter.
  const surface = surfaceRefusal(venue);
  if (surface) throw new Error(surface);
  if (process.env.TRADING_MODE !== 'live') throw new Error('TRADING_MODE is not "live" — refusing to sign an order');
  requireKeys(venue);
  if (!PROVEN_ADAPTERS.has(venue)) throw new Error(`${venue}: adapter unproven — no real call has succeeded, so it cannot place a live order (§46.4)`);
}

// Kraken: HMAC-SHA512 over (path + sha256(nonce+body)).
function krakenSign(pathName, body, secretB64) {
  const hash = crypto.createHash('sha256').update(body.get('nonce') + body.toString()).digest();
  const hmac = crypto.createHmac('sha512', Buffer.from(secretB64, 'base64'));
  hmac.update(Buffer.concat([Buffer.from(pathName), hash]));
  return hmac.digest('base64');
}

let _nonce = 0;
function nextNonce() {
  _nonce = Math.max(Date.now() * 1000, _nonce + 1);
  return String(_nonce);
}

async function krakenSell(sym, qty) {
  const [key, secret] = requireKeys('kraken');
  const pathName = '/0/private/AddOrder';
  const body = new URLSearchParams({ nonce: nextNonce(), pair: SYMBOLS[sym].kraken.replace(/^X+|ZUSD$/g, '') + 'USD', type: 'sell', ordertype: 'market', volume: String(qty) });
  const j = await httpJson('https://api.kraken.com' + pathName, {
    method: 'POST', body: body.toString(),
    headers: { 'API-Key': key, 'API-Sign': krakenSign(pathName, body, secret), 'content-type': 'application/x-www-form-urlencoded' },
  });
  if (j.error && j.error.length) throw new Error(j.error.join(','));
  return { venue: 'kraken', txid: (j.result && j.result.txid && j.result.txid[0]) || null };
}

// Binance.US: HMAC-SHA256 over the query string.
async function binanceusSell(sym, qty) {
  const [key, secret] = requireKeys('binanceus');
  const qs = `symbol=${SYMBOLS[sym].binanceus}&side=SELL&type=MARKET&quantity=${qty}&timestamp=${Date.now()}&recvWindow=5000`;
  const sig = crypto.createHmac('sha256', secret).update(qs).digest('hex');
  const j = await httpJson(`https://api.binance.us/api/v3/order?${qs}&signature=${sig}`, { method: 'POST', headers: { 'X-MBX-APIKEY': key } });
  return { venue: 'binanceus', txid: j.orderId ? String(j.orderId) : null };
}

// Gemini: base64 payload + HMAC-SHA384.
async function geminiSell(sym, qty) {
  const [key, secret] = requireKeys('gemini');
  const payload = Buffer.from(JSON.stringify({
    request: '/v1/order/market', nonce: nextNonce(), symbol: SYMBOLS[sym].gemini,
    side: 'sell', quantity: String(qty), type: 'exchange market',
  })).toString('base64');
  const sig = crypto.createHmac('sha384', secret).update(payload).digest('hex');
  const j = await httpJson('https://api.gemini.com/v1/order/market', {
    method: 'POST',
    headers: { 'X-GEMINI-APIKEY': key, 'X-GEMINI-PAYLOAD': payload, 'X-GEMINI-SIGNATURE': sig, 'content-type': 'text/plain' },
  });
  return { venue: 'gemini', txid: j.order_id || null };
}

// Bitstamp: HMAC-SHA256(nonce+key) hex over form fields.
async function bitstampSell(sym, qty) {
  const [key, secret] = requireKeys('bitstamp');
  const nonce = nextNonce();
  const sig = crypto.createHmac('sha256', secret).update(nonce + key).digest('hex');
  const body = new URLSearchParams({ key, nonce, signature: sig, amount: String(qty) });
  const j = await httpJson(`https://www.bitstamp.net/api/v2/sell/${SYMBOLS[sym].bitstamp}/`, {
    method: 'POST', body: body.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  return { venue: 'bitstamp', txid: j.id ? String(j.id) : null };
}

// Coinbase Advanced: CDP JWT (ES256, ieee-p1363) + base_size market sell.
async function coinbaseSell(sym, qty) {
  const [keyName, privateKey] = requireKeys('coinbase');
  const host = 'api.coinbase.com';
  const uri = 'POST ' + host + '/api/v3/brokerage/orders';
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'ES256', kid: keyName, nonce: crypto.randomBytes(16).toString('hex') })}.${b64({ sub: keyName, iss: 'cdp', nbf: now, exp: now + 120, uri })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const j = await httpJson('https://' + host + '/api/v3/brokerage/orders', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + unsigned + '.' + sig, 'content-type': 'application/json' },
    body: JSON.stringify({
      client_order_id: crypto.randomUUID(), product_id: SYMBOLS[sym].coinbase, side: 'SELL',
      order_configuration: { market_market_ioc: { base_size: String(qty) } },
    }),
  });
  return { venue: 'coinbase', txid: (j.success_response && j.success_response.order_id) || j.order_id || null };
}

// Crypto.com Exchange: HMAC-SHA256 over method+id+api_key+params+nonce.
async function cryptocomSell(sym, qty) {
  const [key, secret] = requireKeys('cryptocom');
  const id = Date.now();
  const nonce = id;
  const params = { instrument_name: SYMBOLS[sym].cryptocom, side: 'SELL', type: 'MARKET', quantity: String(qty) };
  const sigPayload = 'private/create-order' + id + key + JSON.stringify(params) + nonce;
  const sig = crypto.createHmac('sha256', secret).update(sigPayload).digest('hex');
  const j = await httpJson('https://api.crypto.com/exchange/v1/private/create-order', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, method: 'private/create-order', api_key: key, params, nonce, sig }),
  });
  if (j.code !== 0) throw new Error(j.message || 'crypto.com error ' + j.code);
  return { venue: 'cryptocom', txid: (j.result && j.result.order_id) || null };
}

// Alpaca: plain header keys, no signing. `ALPACA_PAPER=1` routes to the paper host, which is a
// real API with real market conditions and no funds — the safest way to prove the path first.
async function alpacaSell(sym, qty) {
  const [key, secret] = requireKeys('alpaca');
  const paper = process.env.ALPACA_PAPER === '1';
  const base = paper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';
  const j = await httpJson(base + '/v2/orders', {
    method: 'POST',
    headers: { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret, 'content-type': 'application/json' },
    body: JSON.stringify({ symbol: productId('alpaca', sym), qty: String(qty), side: 'sell', type: 'market', time_in_force: 'gtc' }),
  });
  return { venue: 'alpaca', txid: j.id || null, paper };
}

const SELLERS = {
  kraken: krakenSell, coinbase: coinbaseSell, binanceus: binanceusSell,
  gemini: geminiSell, bitstamp: bitstampSell, cryptocom: cryptocomSell,
  alpaca: alpacaSell,
};

// The one entry point for a real order: gate first, then sign. Throws with the reason it refused.
async function placeMarketSell(venue, sym, qty) {
  if (!VENUE_META[venue]) throw new Error(`unknown venue "${venue}"`);
  if (!(Number(qty) > 0)) throw new Error('qty must be > 0');
  // Order of refusal matters: a venue that can never trade here says so first, then whether it
  // even lists the asset, then whether this box is allowed and armed to sign.
  const surface = surfaceRefusal(venue);
  if (surface) throw new Error(surface);
  if (!productId(venue, sym)) throw new Error(`${venue} does not list ${sym}`);
  assertArmed(venue);
  if (!SELLERS[venue]) throw new Error(`${venue}: no sell adapter implemented`);
  return SELLERS[venue](sym, qty);
}

// Which live adapters are armed right now, and whether each is proven.
function adapters() {
  return Object.keys(VENUE_META).map((venue) => {
    const meta = VENUE_META[venue];
    const present = meta.keys.filter((k) => !!process.env[k]).length;
    const exec = meta.exec || 'us';
    return {
      venue, auth: meta.auth, feePct: meta.feePct, quote: meta.quote, exec,
      keysPresent: `${present}/${meta.keys.length}`,
      // A geo-restricted venue is never "armed", however good its book or its keys.
      armed: exec === 'us' && process.env.TRADING_MODE === 'live' && present === meta.keys.length && PROVEN_ADAPTERS.has(venue),
      proven: PROVEN_ADAPTERS.has(venue),
      paperProven: PAPER_PROVEN.has(venue),
    };
  });
}

// ---- cli ------------------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');

  if (argv.includes('--adapters')) {
    const rows = adapters();
    if (json) return console.log(JSON.stringify(rows, null, 2));
    console.log('\n  LIVE ADAPTERS (all need TRADING_MODE=live + keys + a proven call)\n');
    for (const a of rows) console.log(`    ${a.venue.padEnd(10)} ${a.auth.padEnd(15)} fee ${String(a.feePct).padStart(5)}%  keys ${a.keysPresent}  proven ${a.proven ? 'yes' : 'no'}  armed ${a.armed ? 'YES' : 'no'}`);
    return console.log('');
  }

  if (argv.includes('--dex')) {
    const probes = [
      ['jupiter', 'SOL', 'USDC', 1e9],
      ['kyberswap', 'WETH', 'USDC', 1e16],
    ];
    const rows = [];
    for (const [v, from, to, amount] of probes) {
      try { rows.push(await quote(v, from, to, amount)); }
      catch (e) { rows.push({ venue: v, from, to, error: e.message }); }
    }
    if (json) return console.log(JSON.stringify({ at: nowIso(), quotes: rows }, null, 2));
    console.log(`\n  DEX QUOTES (keyless)  ${nowIso()}\n`);
    for (const q of rows) {
      if (q.error) { console.log(`    ${q.venue.padEnd(10)} — ${q.error}`); continue; }
      console.log(`    ${q.venue.padEnd(10)} ${q.chain.padEnd(7)} ${q.from}->${q.to}  in ${q.amountIn}  out ${q.amountOut}${q.amountOutUsd ? '  ($' + q.amountOutUsd + ')' : ''}${q.gasUsd ? '  gas $' + q.gasUsd : ''}`);
    }
    return console.log('');
  }

  if (argv.includes('--prove')) {
    const venue = argv[argv.indexOf('--prove') + 1];
    if (venue !== 'alpaca') return console.log('  --prove currently supports alpaca — the only venue in the layer with a paper endpoint.');
    if (!argv.includes('--yes')) return console.log('  refusing: add --yes to place the tiny PAPER order.');
    if (process.env.ALPACA_PAPER !== '1') return console.log('  refusing: set ALPACA_PAPER=1 — proof first runs on the paper host, never with funds.');
    try {
      const r = await alpacaSell('BTC', 0.0001);
      const rec = markProven('alpaca', 'paper', 'paper market sell 0.0001 BTC/USD · order ' + (r.txid || 'n/a'));
      return console.log(`  paper order accepted: ${r.txid || 'no id'}  ·  recorded ${rec.mode} proof for ${venue} (proves the request path, not live funds)`);
    } catch (e) {
      return console.log(`  proof failed: ${e.message}`);
    }
  }

  const syms = argv.filter((a) => /^[A-Z]{2,5}$/.test(a));
  const list = syms.length ? syms : ['BTC', 'ETH', 'SOL'];
  const out = [];
  for (const sym of list) {
    const r = await bookAll(sym);
    out.push(r);
    await sleep(150);
  }

  if (json) return console.log(JSON.stringify({ at: nowIso(), usdtUsd: await usdtUsd().catch(() => null), symbols: out }, null, 2));

  const basis = await usdtUsd().catch(() => null);
  console.log(`\n  CROSS-VENUE BOOK  ${nowIso()}   USDT/USD basis ${basis ? basis.toFixed(5) : 'n/a'}\n`);
  for (const r of out) {
    console.log(`  ${r.sym}  (${r.books.length} venues, spread ${r.venueSpreadPct === null ? 'n/a' : r.venueSpreadPct.toFixed(3) + '%'})`);
    const sorted = r.books.slice().sort((a, b) => b.netBidUsd - a.netBidUsd);
    for (const b of sorted) {
      const tag = (r.best && b.venue === r.best.venue ? ' <== best book' : '')
        + (r.bestExecutable && b.venue === r.bestExecutable.venue ? '  <== best executable' : '')
        + (b.executable ? '' : '  (data only)');
      console.log(`    ${b.venue.padEnd(10)} ${b.quote.padEnd(4)} bid ${b.bid.toPrecision(7).padEnd(12)} net $${b.netBidUsd.toPrecision(7)}  fee ${b.feePct}%${tag}`);
    }
    if (r.best && r.bestExecutable && r.best.venue !== r.bestExecutable.venue) {
      console.log(`    (${r.best.venue} shows the richest bid but cannot be ordered on from this account)`);
    }
    for (const e of r.errors) console.log(`    ${e.venue.padEnd(10)} — ${e.error}`);
    console.log('');
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('venues failed:', e.message); process.exit(1); });
}

module.exports = {
  VENUE_META, SYMBOLS, TEMPLATES, DEX_VENUES, PROVEN_ADAPTERS, PAPER_PROVEN,
  usdtUsd, book, bookAll, bestSellVenue, quote, productId, venuesFor,
  placeMarketSell, adapters, assertArmed, surfaceRefusal, markProven,
};
