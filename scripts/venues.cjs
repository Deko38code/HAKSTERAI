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
 */

const crypto = require('crypto');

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
  cryptocom: { quote: 'USDT', feePct: 0.075, keys: ['CRYPTOCOM_API_KEY', 'CRYPTOCOM_API_SECRET'], auth: 'hmac-sha256' },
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

// Adapters whose live order path has NOT been proven with one real call are marked unproven.
// A venue that is not proven cannot be used for a live order, however good its public book.
const PROVEN_ADAPTERS = new Set([]);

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

const READERS = {
  kraken: krakenBook, coinbase: coinbaseBook, binanceus: binanceusBook,
  gemini: geminiBook, bitstamp: bitstampBook, cryptocom: cryptocomBook,
};

// One venue's live book for one symbol, with the quote normalised to USD.
async function book(venue, sym) {
  const meta = VENUE_META[venue];
  const row = SYMBOLS[sym];
  if (!meta) throw new Error(`unknown venue "${venue}"`);
  if (!row || !row[venue]) throw new Error(`${venue} does not list ${sym}`);
  const raw = await READERS[venue](row[venue]);
  const basis = meta.quote === 'USDT' ? await usdtUsd() : 1;
  return {
    venue, sym, quote: meta.quote, basis: r4(basis),
    bid: raw.bid, ask: raw.ask, last: raw.last,
    bidUsd: raw.bid * basis, askUsd: raw.ask * basis,
    chg24: Number.isFinite(raw.chg24) ? raw.chg24 : null,
    rangePos: Number.isFinite(raw.rangePos) ? raw.rangePos : null,
    vol24: Number.isFinite(raw.vol24) ? raw.vol24 : null,
    feePct: meta.feePct,
    // What selling one unit actually nets, in USD, after this venue's taker fee.
    netBidUsd: raw.bid * basis * (1 - meta.feePct / 100),
  };
}

// Every venue that lists the symbol, in parallel. A failing venue is reported, not fatal.
async function bookAll(sym) {
  const row = SYMBOLS[sym] || {};
  const venues = Object.keys(row);
  const settled = await Promise.all(
    venues.map((v) => book(v, sym).then((b) => ({ ok: true, b })).catch((e) => ({ ok: false, venue: v, error: e.message })))
  );
  const books = settled.filter((s) => s.ok).map((s) => s.b);
  const errors = settled.filter((s) => !s.ok).map((s) => ({ venue: s.venue, error: s.error }));
  const best = books.slice().sort((a, b) => b.netBidUsd - a.netBidUsd)[0] || null;
  const worst = books.slice().sort((a, b) => a.netBidUsd - b.netBidUsd)[0] || null;
  return {
    sym,
    books,
    errors,
    best,
    worst,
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

// ---- private: per-venue market sell ---------------------------------------------------------

function requireKeys(venue) {
  const meta = VENUE_META[venue];
  if (!meta) throw new Error(`unknown venue "${venue}"`);
  const missing = meta.keys.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`${venue}: missing ${missing.join(' / ')} in env`);
  return meta.keys.map((k) => process.env[k]);
}

function assertArmed(venue) {
  // Three independent gates: the mode, the keys, and a proven adapter. All must be true.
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

const SELLERS = {
  kraken: krakenSell, coinbase: coinbaseSell, binanceus: binanceusSell,
  gemini: geminiSell, bitstamp: bitstampSell, cryptocom: cryptocomSell,
};

// The one entry point for a real order: gate first, then sign. Throws with the reason it refused.
async function placeMarketSell(venue, sym, qty) {
  if (!SYMBOLS[sym] || !SYMBOLS[sym][venue]) throw new Error(`${venue} does not list ${sym}`);
  if (!(Number(qty) > 0)) throw new Error('qty must be > 0');
  assertArmed(venue);
  return SELLERS[venue](sym, qty);
}

// Which live adapters are armed right now, and whether each is proven.
function adapters() {
  return Object.keys(VENUE_META).map((venue) => {
    const meta = VENUE_META[venue];
    const present = meta.keys.filter((k) => !!process.env[k]).length;
    return {
      venue, auth: meta.auth, feePct: meta.feePct, quote: meta.quote,
      keysPresent: `${present}/${meta.keys.length}`,
      armed: process.env.TRADING_MODE === 'live' && present === meta.keys.length && PROVEN_ADAPTERS.has(venue),
      proven: PROVEN_ADAPTERS.has(venue),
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
      const tag = r.best && b.venue === r.best.venue ? ' <== best sell' : '';
      console.log(`    ${b.venue.padEnd(10)} ${b.quote.padEnd(4)} bid ${b.bid.toPrecision(7).padEnd(12)} net $${b.netBidUsd.toPrecision(7)}  fee ${b.feePct}%${tag}`);
    }
    for (const e of r.errors) console.log(`    ${e.venue.padEnd(10)} — ${e.error}`);
    console.log('');
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('venues failed:', e.message); process.exit(1); });
}

module.exports = {
  VENUE_META, SYMBOLS, PROVEN_ADAPTERS, usdtUsd, book, bookAll, bestSellVenue,
  placeMarketSell, adapters, assertArmed,
};
