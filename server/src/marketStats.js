'use strict';

/**
 * marketStats — live Bitcoin / market / network statistics for the KIMCHI Bot.
 *
 * Owner (2026-11-30): "and make the kimchi bot have all bitcoin stats real time
 * coin gecko etc".
 *
 * SOURCES (public, read-only, no login required):
 *   - CoinGecko  → Bitcoin price/market cap/volume/24h high-low/ATH/supply,
 *                  global market cap + BTC/ETH dominance, top coins by cap.
 *   - mempool.space → block height, hashrate, difficulty + retarget progress,
 *                  recommended fees, mempool backlog. Bitcoin-only network data
 *                  that CoinGecko does not serve.
 *
 * CADENCE: one shared snapshot per minute. CoinGecko's free tier is rate
 * limited (roughly 5–15 calls/min), so every reader is served from this single
 * in-memory snapshot — the page polling every 60 s costs nothing extra. A
 * refresh that fails keeps the previous good snapshot and records the error;
 * it never blanks the numbers and never hammers the API. An optional
 * COINGECKO_API_KEY (demo key) is passed as a header when present and is never
 * printed, logged or written to disk (§9, §23, §31).
 *
 * HONESTY: every value is read or null — no estimate, no interpolation. A
 * section that failed this cycle is null and says `unavailable`, never a stale
 * number dressed as fresh (§10, §13).
 *
 * RULES: writes only this project's own data dir (§16); atomic file writes;
 * a recursive setTimeout (no overlap) that never restarts anything (§37, §45);
 * MARKET_STATS=off disables the scheduler.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data', 'kimchi-bot');
const MARKET_FILE = path.join(DATA_DIR, 'market.json');

const REFRESH_MS = 60 * 1000;          // one snapshot per minute
const STALE_AFTER_MS = 5 * 60 * 1000;  // older than this is labelled stale

const CG = 'https://api.coingecko.com/api/v3';
const MEMPOOL = 'https://mempool.space/api';

// ---- helpers -------------------------------------------------------------
function ensureDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* exists */ }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJsonAtomic(file, obj) {
  ensureDir();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A finite number or null — never NaN, never a guess.
function n(v) {
  if (v == null) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}
function get(obj, ...pathParts) {
  let cur = obj;
  for (const k of pathParts) { if (cur == null) return null; cur = cur[k]; }
  return cur == null ? null : cur;
}

async function jfetch(url, { tries = 2, timeout = 12000, headers = {} } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
      if (!r.ok) {
        const e = new Error('http ' + r.status);
        e.status = r.status;
        throw e;
      }
      return await r.json();
    } catch (e) {
      lastErr = e;
      // A 4xx that is not a rate limit will not improve on retry.
      if (e.status && e.status !== 429 && e.status < 500) break;
      if (i < tries - 1) await sleep(700);
    }
  }
  throw lastErr;
}

function cgHeaders() {
  const key = process.env.COINGECKO_API_KEY;
  // Value goes into a request header only — never into a log line (§9, §23).
  return key ? { 'x-cg-demo-api-key': String(key) } : {};
}

// Keyless CoinPaprika fallbacks (no key, no signup). CoinGecko's free tier is
// IP-rate-limited and both boxes share one public IP, so a section read can 429.
// Each mapper returns the same shape its CoinGecko reader returns; a field
// CoinPaprika does not serve (24h high/low, circulating supply, ETH dominance)
// stays null — never guessed (§10, §13). The CoinGecko reader is kept as the
// primary and only backed up when it fails (fix-only rule).
async function bitcoinFromPaprika() {
  const t = await jfetch('https://api.coinpaprika.com/v1/tickers/btc-bitcoin', { tries: 1 });
  const q = (t && t.quotes && t.quotes.USD) || {};
  return {
    id: 'bitcoin', symbol: (t && t.symbol) || null, name: (t && t.name) || 'Bitcoin',
    rank: n(t && t.rank),
    priceUsd: n(q.price), marketCapUsd: n(q.market_cap), volume24Usd: n(q.volume_24h),
    high24Usd: null, low24Usd: null,
    chg24Pct: n(q.percent_change_24h), chg7dPct: n(q.percent_change_7d),
    chg30dPct: n(q.percent_change_30d), chg1yPct: n(q.percent_change_1y),
    athUsd: n(q.ath_price), athChangePct: n(q.percent_from_price_ath),
    athDate: q.ath_date || null,
    atlUsd: null, atlDate: null,
    circulatingSupply: null, totalSupply: n(t && t.total_supply), maxSupply: n(t && t.max_supply),
    fdvUsd: null, marketCapRank24hChange: null,
    sourceUpdatedAt: (t && t.last_updated) || null,
  };
}
async function globalFromPaprika() {
  const g = await jfetch('https://api.coinpaprika.com/v1/global', { tries: 1 });
  return {
    totalMarketCapUsd: n(g.market_cap_usd), totalVolume24Usd: n(g.volume_24h_usd),
    btcDominancePct: n(g.bitcoin_dominance_percentage), ethDominancePct: null,
    activeCryptocurrencies: n(g.cryptocurrencies_number), markets: null,
    marketCapChange24Pct: n(g.market_cap_change_24h),
    sourceUpdatedAt: g.last_updated ? new Date(g.last_updated * 1000).toISOString() : null,
  };
}
async function topFromPaprika() {
  const rows = await jfetch('https://api.coinpaprika.com/v1/tickers?limit=10', { tries: 1 });
  if (!Array.isArray(rows)) return [];
  return rows.map((t) => {
    const q = (t && t.quotes && t.quotes.USD) || {};
    const id = typeof t.id === 'string' && t.id.includes('-') ? t.id.slice(t.id.indexOf('-') + 1) : t.id;
    return {
      rank: n(t.rank), id, symbol: t.symbol || null, name: t.name || null,
      priceUsd: n(q.price), marketCapUsd: n(q.market_cap),
      volume24Usd: n(q.volume_24h), chg24Pct: n(q.percent_change_24h),
    };
  });
}

// ---- section readers (each null-safe, each may fail alone) ---------------
async function readBitcoin() { try { return await readBitcoinCG(); } catch { return bitcoinFromPaprika(); } }
async function readBitcoinCG() {
  const d = await jfetch(
    `${CG}/coins/bitcoin?localization=false&tickers=false&community_data=false&developer_data=false&sparkline=false`,
    { headers: cgHeaders() },
  );
  const md = d.market_data || {};
  return {
    id: 'bitcoin',
    symbol: get(d, 'symbol') || null,
    name: get(d, 'name') || 'Bitcoin',
    rank: n(get(d, 'market_cap_rank')),
    priceUsd: n(get(md, 'current_price', 'usd')),
    marketCapUsd: n(get(md, 'market_cap', 'usd')),
    volume24Usd: n(get(md, 'total_volume', 'usd')),
    high24Usd: n(get(md, 'high_24h', 'usd')),
    low24Usd: n(get(md, 'low_24h', 'usd')),
    chg24Pct: n(get(md, 'price_change_percentage_24h')),
    chg7dPct: n(get(md, 'price_change_percentage_7d')),
    chg30dPct: n(get(md, 'price_change_percentage_30d')),
    chg1yPct: n(get(md, 'price_change_percentage_1y')),
    athUsd: n(get(md, 'ath', 'usd')),
    athChangePct: n(get(md, 'ath_change_percentage', 'usd')),
    athDate: get(md, 'ath_date', 'usd') || null,
    atlUsd: n(get(md, 'atl', 'usd')),
    atlDate: get(md, 'atl_date', 'usd') || null,
    circulatingSupply: n(get(md, 'circulating_supply')),
    totalSupply: n(get(md, 'total_supply')),
    maxSupply: n(get(md, 'max_supply')),
    fdvUsd: n(get(md, 'fully_diluted_valuation', 'usd')),
    marketCapRank24hChange: null,
    sourceUpdatedAt: get(d, 'last_updated') || null,
  };
}

async function readGlobal() { try { return await readGlobalCG(); } catch { return globalFromPaprika(); } }
async function readGlobalCG() {
  const d = await jfetch(`${CG}/global`, { headers: cgHeaders() });
  const g = d.data || {};
  return {
    totalMarketCapUsd: n(get(g, 'total_market_cap', 'usd')),
    totalVolume24Usd: n(get(g, 'total_volume', 'usd')),
    btcDominancePct: n(get(g, 'market_cap_percentage', 'btc')),
    ethDominancePct: n(get(g, 'market_cap_percentage', 'eth')),
    activeCryptocurrencies: n(get(g, 'active_cryptocurrencies')),
    markets: n(get(g, 'markets')),
    marketCapChange24Pct: n(g.market_cap_change_percentage_24h_usd),
    sourceUpdatedAt: g.updated_at ? new Date(g.updated_at * 1000).toISOString() : null,
  };
}

async function readTop() { try { return await readTopCG(); } catch { return topFromPaprika(); } }
async function readTopCG() {
  const rows = await jfetch(
    `${CG}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&sparkline=false&price_change_percentage=24h`,
    { headers: cgHeaders() },
  );
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({
    rank: n(r.market_cap_rank),
    id: r.id || null,
    symbol: r.symbol || null,
    name: r.name || null,
    priceUsd: n(r.current_price),
    marketCapUsd: n(r.market_cap),
    volume24Usd: n(r.total_volume),
    chg24Pct: n(r.price_change_percentage_24h),
  }));
}

async function readNetwork() {
  const [height, hashrate, fees, mempool, diffAdj] = await Promise.allSettled([
    jfetch(`${MEMPOOL}/blocks/tip/height`, { timeout: 8000 }),
    jfetch(`${MEMPOOL}/v1/mining/hashrate/1d`, { timeout: 10000 }),
    jfetch(`${MEMPOOL}/v1/fees/recommended`, { timeout: 8000 }),
    jfetch(`${MEMPOOL}/mempool`, { timeout: 8000 }),
    jfetch(`${MEMPOOL}/v1/difficulty-adjustment`, { timeout: 8000 }),
  ]);
  const ok = (s) => (s.status === 'fulfilled' ? s.value : null);

  const h = ok(hashrate);
  const f = ok(fees);
  const m = ok(mempool);
  const da = ok(diffAdj);
  const heightVal = ok(height);

  const out = {
    blockHeight: Number.isFinite(Number(heightVal)) ? Number(heightVal) : null,
    hashrateHs: n(get(h, 'currentHashrate')),
    difficulty: n(get(h, 'currentDifficulty')),
    feesSatVb: f ? {
      fastest: n(f.fastestFee),
      halfHour: n(f.halfHourFee),
      hour: n(f.hourFee),
      economy: n(f.economyFee),
      minimum: n(f.minimumFee),
    } : null,
    mempool: m ? {
      txCount: n(m.count),
      vsizeBytes: n(m.vsize),
      totalFeeBtc: n(m.total_fee),
    } : null,
    retarget: da ? {
      progressPct: n(get(da, 'progressPercent')),
      difficultyChangePct: n(get(da, 'difficultyChange')),
      remainingBlocks: n(get(da, 'remainingBlocks')),
      estimatedRetargetDate: da.estimatedRetargetDate ? new Date(da.estimatedRetargetDate).toISOString() : null,
      remainingTimeMs: n(get(da, 'remainingTime')),
    } : null,
    unavailable: {
      blockHeight: heightVal == null,
      hashrate: !h,
      fees: !f,
      mempool: !m,
      retarget: !da,
    },
  };
  return out;
}

// ---- snapshot state ------------------------------------------------------
const state = {
  at: null,
  error: null,
  refreshing: false,
  timer: null,
  nextAt: null,
  data: null,
};

async function refresh() {
  if (state.refreshing) return state.data;
  state.refreshing = true;
  const started = Date.now();
  try {
    const [btc, glob, top, net] = await Promise.allSettled([
      readBitcoin(), readGlobal(), readTop(), readNetwork(),
    ]);
    const ok = (s) => (s.status === 'fulfilled' ? s.value : null);
    const errors = {};
    if (btc.status === 'rejected') errors.bitcoin = String(btc.reason && btc.reason.message || btc.reason);
    if (glob.status === 'rejected') errors.global = String(glob.reason && glob.reason.message || glob.reason);
    if (top.status === 'rejected') errors.top = String(top.reason && top.reason.message || top.reason);
    if (net.status === 'rejected') errors.network = String(net.reason && net.reason.message || net.reason);

    const prev = state.data;
    const data = {
      at: nowIso(),
      durationMs: Date.now() - started,
      bitcoin: ok(btc) || (prev && prev.bitcoin) || null,
      global: ok(glob) || (prev && prev.global) || null,
      top: ok(top) || (prev && prev.top) || [],
      network: ok(net) || (prev && prev.network) || null,
      sources: {
        bitcoin: btc.status === 'fulfilled' ? 'ok' : 'unavailable',
        global: glob.status === 'fulfilled' ? 'ok' : 'unavailable',
        top: top.status === 'fulfilled' ? 'ok' : 'unavailable',
        network: net.status === 'fulfilled' ? 'ok' : 'unavailable',
      },
      errors: Object.keys(errors).length ? errors : null,
    };
    // Refuse to persist an empty snapshot: if everything failed and there is no
    // previous data, keep the error and leave the numbers null rather than
    // writing a file that looks like real zeroes (§10, §13).
    state.data = data;
    state.at = data.at;
    state.error = Object.keys(errors).length ? Object.values(errors).join('; ') : null;
    if (data.bitcoin || data.global || (data.top && data.top.length) || data.network) {
      try { writeJsonAtomic(MARKET_FILE, data); } catch { /* best effort */ }
    }
    return data;
  } catch (e) {
    state.error = e.message;
    return state.data;
  } finally {
    state.refreshing = false;
  }
}

function loadFromDisk() {
  if (state.data) return;
  const disk = readJson(MARKET_FILE, null);
  if (disk && disk.at) state.data = disk;
}

function ageMs() {
  if (!state.at) loadFromDisk();
  if (!state.data || !state.data.at) return null;
  return Date.now() - new Date(state.data.at).getTime();
}

// Full snapshot for GET /api/tracker/market.
function snapshot() {
  loadFromDisk();
  const age = ageMs();
  return {
    ok: !!(state.data && state.data.bitcoin),
    warming: !state.data,
    stale: age != null ? age > STALE_AFTER_MS : null,
    ageMs: age,
    refreshMs: REFRESH_MS,
    nextRefreshAt: state.nextAt,
    lastError: state.error,
    ...(state.data || {}),
  };
}

// Compact block for /api/tracker/status — reads the cache only, never network.
function summary() {
  loadFromDisk();
  const d = state.data;
  if (!d) return { available: false };
  const b = d.bitcoin || {};
  const g = d.global || {};
  const net = d.network || {};
  const age = ageMs();
  return {
    available: true,
    at: d.at || null,
    stale: age != null ? age > STALE_AFTER_MS : null,
    btcPriceUsd: b.priceUsd != null ? b.priceUsd : null,
    btcChg24Pct: b.chg24Pct != null ? b.chg24Pct : null,
    btcDominancePct: g.btcDominancePct != null ? g.btcDominancePct : null,
    totalMarketCapUsd: g.totalMarketCapUsd != null ? g.totalMarketCapUsd : null,
    blockHeight: net.blockHeight != null ? net.blockHeight : null,
    sources: d.sources || null,
  };
}

function stop() {
  if (state.timer) { clearTimeout(state.timer); state.timer = null; }
  return { running: false };
}

function start({ intervalMs } = {}) {
  if (process.env.MARKET_STATS === 'off') return { running: false, disabled: true };
  if (state.timer) return { running: true, alreadyScheduled: true, intervalMs: REFRESH_MS };
  ensureDir();
  loadFromDisk();

  const tick = async () => {
    try { await refresh(); } catch { /* recorded in state.error */ }
    state.nextAt = new Date(Date.now() + REFRESH_MS).toISOString();
    state.timer = setTimeout(tick, REFRESH_MS);
    if (typeof state.timer.unref === 'function') state.timer.unref();
  };
  // First fetch shortly after boot so the page has real numbers quickly.
  state.nextAt = new Date(Date.now() + 2500).toISOString();
  state.timer = setTimeout(tick, 2500);
  if (typeof state.timer.unref === 'function') state.timer.unref();
  return { running: true, intervalMs: REFRESH_MS };
}

module.exports = {
  start,
  stop,
  refresh,
  snapshot,
  summary,
  DATA_DIR,
  REFRESH_MS,
};
