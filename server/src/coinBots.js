'use strict';

/**
 * coinBots — top-coin sentinel bots that run ON the HaksterAI platform.
 *
 * Owner (2026-11-30): "and build bitcoin bots for top coins".
 *
 * This is the KIMCHI bot's pattern applied to the majors. The difference is the
 * signal set: a major like BTC/ETH/SOL trades on exchanges rather than in one
 * on-chain pool, so there is no single "vault" or "deployer" to watch. What
 * matters for a top coin is price momentum, 24h move, volume spike, rank flip
 * and distance from the all-time high — all served by CoinGecko's markets
 * endpoint.
 *
 * ONE CALL PER CYCLE. CoinGecko's free tier is rate limited, so a whole cycle
 * is a single `/coins/markets` request covering every top coin at once. Adding
 * coins is data (a bigger `per_page`), not more requests, and the 60 s Bitcoin
 * block on /tracker is a separate cached snapshot (marketStats.js) — the two
 * never share a cycle and never contend.
 *
 * WHAT IT DOES NOT DO:
 *   - Nothing is invented: a value that could not be read is `null`, never a
 *     guess (§10, §13). A cycle that fails keeps the last good state and
 *     records the error rather than blanking the numbers.
 *   - No auth, no scraping behind logins, no third-party infrastructure
 *     probing. Public read-only market data only.
 *
 * RULES IT FOLLOWS:
 *   - READ before write: the previous state is the baseline every cycle diffs.
 *   - Append-only history: snapshots.jsonl and events.jsonl are never rewritten
 *     (a size cap keeps the newest half so a long-running bot stays bounded).
 *   - Never restarts anything (§37, §45): a recursive setTimeout loop (no
 *     overlap), disabled with COIN_BOTS=off.
 *   - HaksterAI's own data dir only (§16): server/data/kimchi-bot/coins/.
 *   - An optional COINGECKO_API_KEY (demo) is sent as a header only — never
 *     printed, logged or written to disk (§9, §23, §31).
 */

const fs = require('fs');
const path = require('path');
const coinIds = require('./coinIds');

const BASE_DIR = path.join(__dirname, '..', 'data', 'kimchi-bot');
const DATA_DIR = path.join(BASE_DIR, 'coins');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SNAP_FILE = path.join(DATA_DIR, 'snapshots.jsonl');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');
const HEARTBEAT_FILE = path.join(DATA_DIR, 'heartbeat.json');

const DEFAULT_INTERVAL_MS = 180 * 1000;  // 3 min: one markets call; both boxes share one IP
const STALE_AFTER_MS = 8 * 60 * 1000;
const MAX_EVENTS_RETURNED = 100;
const MAX_HISTORY_CYCLES = 240;          // for a coin detail history
const VOL_HISTORY_LEN = 12;              // rolling window for volume-spike detection

const CG = 'https://api.coingecko.com/api/v3';

// Default watch set = the top N by market cap. The owner can raise N or pin an
// explicit list; once config.json exists it is the source of truth.
// Stablecoins track ~$1 by design, so a price/volume sentinel on them produces
// noise, not signal. They are excluded from the default watch set; `extras` can
// still pin one explicitly if the owner wants to watch a peg.
const STABLE_IDS = [
  'tether', 'usd-coin', 'dai', 'binance-usd', 'true-usd', 'first-digital-usd',
  'usds', 'paypal-usd', 'ethena-usde', 'frax', 'usdd', 'gemini-dollar', 'usual-usd',
];

// 1:1 wrapped representations of an asset the tracker already holds (WBTC, cbBTC,
// WETH, wstETH). Keeping them crowds real movers out of the top-N with the same
// underlying and makes the desk print one TRIM five times. Excluded by default;
// `allowWrapped` re-enables them (a wstETH depeg watch, say).
const WRAPPED_IDS = coinIds.WRAPPED_IDS;

const DEFAULT_CONFIG = {
  // 81 keeps the whole top 100 in view: fetchTop over-fetches by the excluded
  // stables/wrappers (81 + 19 = 100, one request), so a full top-100 board
  // survives the exclusions instead of stopping at the top 50 (owner, 2026-12-05:
  // "always stay sharp on all top trading coins").
  topN: 81,
  extras: [],                          // explicit coin ids to include beyond the top N
  exclude: [...STABLE_IDS],            // coin ids to drop from the top N
};

// ---- small fs helpers ----------------------------------------------------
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
function appendJsonlCapped(file, obj, capBytes) {
  ensureDir();
  try {
    const st = fs.statSync(file);
    if (st.size > capBytes) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const keep = lines.slice(Math.floor(lines.length / 2));
      fs.writeFileSync(file, keep.join('\n') + '\n');
    }
  } catch { /* file does not exist yet */ }
  try { fs.appendFileSync(file, JSON.stringify(obj) + '\n'); } catch { /* best effort */ }
}

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A finite number or null — never NaN, never a guess.
function n(v) {
  if (v == null) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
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
      // 429 = the IP-level rate limit. Retrying immediately only spends more of
      // the budget, so stop this cycle and let the next scheduled one try again
      // (both boxes share one public IP, so this matters). Other 4xx are final.
      if (e.status === 429) break;
      if (e.status && e.status < 500) break;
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

// Keyless fallback: CoinGecko's free tier is IP-rate-limited (429) and both
// boxes share one public IP, so a burst can flip a cycle to `error`. CoinPaprika
// needs no key and no signup and carries every field this bot maps. When the
// CoinGecko call fails we reshape its tickers into CoinGecko's markets rows so
// the downstream mapping in fetchTop is untouched (fix-only: primary kept, a
// fallback added — never a replacement). Fields CoinPaprika does not serve
// (24h high/low, circulating supply) stay null, never guessed (§10).
async function fetchMarketRows(url, cfg) {
  try {
    return await jfetch(url, { headers: cgHeaders() });
  } catch (primaryErr) {
    const limit = Math.min(100, Math.max(cfg.topN + (cfg.exclude || []).length, 10));
    let tickers;
    try {
      tickers = await jfetch(`https://api.coinpaprika.com/v1/tickers?limit=${limit}`, { tries: 1 });
    } catch { throw primaryErr; }
    if (!Array.isArray(tickers)) throw primaryErr;
    return tickers.map((t) => {
      const q = (t && t.quotes && t.quotes.USD) || {};
      // CoinPaprika ids are `<symbol>-<slug>`; the slug is the CoinGecko-style id
      // (btc-bitcoin -> bitcoin, usdc-usd-coin -> usd-coin), so state/diff keys
      // stay stable across a source flip.
      const sliced = typeof t.id === 'string' && t.id.includes('-') ? t.id.slice(t.id.indexOf('-') + 1) : t.id;
      // CoinPaprika's slug is NOT always CoinGecko's id (measured: 17 of the top
      // 100 differ), so map it back or the same coin is recorded twice and its
      // series splits. Unmapped ids pass through unchanged.
      const id = coinIds.fromPaprika(t.id, sliced);
      return {
        id,
        symbol: t.symbol || null,
        name: t.name || id,
        market_cap_rank: t.rank,
        current_price: q.price,
        market_cap: q.market_cap,
        total_volume: q.volume_24h,
        high_24h: null,
        low_24h: null,
        price_change_percentage_1h_in_currency: q.percent_change_1h,
        price_change_percentage_24h_in_currency: q.percent_change_24h,
        price_change_percentage_7d_in_currency: q.percent_change_7d,
        ath: q.ath_price,
        ath_change_percentage: q.percent_from_price_ath,
        circulating_supply: null,
        max_supply: t.max_supply,
        last_updated: t.last_updated || null,
      };
    });
  }
}

// ---- config --------------------------------------------------------------
function config() {
  const stored = readJson(CONFIG_FILE, null);
  const cfg = stored && typeof stored === 'object' ? { ...DEFAULT_CONFIG, ...stored } : { ...DEFAULT_CONFIG };
  cfg.topN = Math.max(1, Math.min(Number(cfg.topN) || DEFAULT_CONFIG.topN, 100));
  cfg.extras = Array.isArray(cfg.extras) ? cfg.extras.filter((x) => typeof x === 'string').slice(0, 50) : [];
  cfg.exclude = Array.isArray(cfg.exclude) ? cfg.exclude.filter((x) => typeof x === 'string').slice(0, 100) : cfg.exclude;
  // Stablecoins are always excluded from the default set even if an older
  // config.json was written before they were added — pinned via `extras` to
  // watch a peg on purpose.
  if (!cfg.allowStables) cfg.exclude = Array.from(new Set([...(cfg.exclude || []), ...STABLE_IDS]));
  if (!cfg.allowWrapped) cfg.exclude = Array.from(new Set([...(cfg.exclude || []), ...WRAPPED_IDS]));
  return cfg;
}
function saveConfig(patch) {
  const cur = config();
  const next = {
    topN: patch.topN != null ? Math.max(1, Math.min(Number(patch.topN) || cur.topN, 100)) : cur.topN,
    extras: Array.isArray(patch.extras) ? patch.extras.filter((x) => typeof x === 'string').slice(0, 50) : cur.extras,
    exclude: Array.isArray(patch.exclude) ? patch.exclude.filter((x) => typeof x === 'string').slice(0, 100) : cur.exclude,
  };
  writeJsonAtomic(CONFIG_FILE, next);
  return next;
}

// ---- market fetch --------------------------------------------------------
// One request covers every coin this cycle. Returns a map keyed by coin id.
async function fetchTop(cfg) {
  // Over-fetch by the number of excluded ids so dropping the stables still
  // leaves a full top-N of real movers.
  const perPage = Math.min(100, Math.max(cfg.topN + (cfg.exclude || []).length, cfg.topN, 1));
  const url = `${CG}/coins/markets?vs_currency=usd&order=market_cap_desc` +
    `&per_page=${perPage}&page=1&sparkline=false` +
    `&price_change_percentage=1h,24h,7d`;
  const rows = await fetchMarketRows(url, cfg);
  if (!Array.isArray(rows)) throw new Error('unexpected markets payload');

  const coins = {};
  for (const r of rows) {
    if (!r || !r.id) continue;
    coins[r.id] = {
      id: r.id,
      symbol: r.symbol ? String(r.symbol).toUpperCase() : null,
      name: r.name || r.id,
      rank: n(r.market_cap_rank),
      priceUsd: n(r.current_price),
      marketCapUsd: n(r.market_cap),
      volume24Usd: n(r.total_volume),
      high24Usd: n(r.high_24h),
      low24Usd: n(r.low_24h),
      chg1hPct: n(r.price_change_percentage_1h_in_currency),
      chg24Pct: n(r.price_change_percentage_24h_in_currency),
      chg7dPct: n(r.price_change_percentage_7d_in_currency),
      athUsd: n(r.ath),
      athChangePct: n(r.ath_change_percentage),
      circulatingSupply: n(r.circulating_supply),
      maxSupply: n(r.max_supply),
      // Real logo from the market feed (2026-12-05: "real pics of coins"). A
      // non-https or missing value stays null so the UI shows a letter tile
      // instead of a broken image.
      imageUrl: (typeof r.image === 'string' && /^https:\/\//.test(r.image)) ? r.image : null,
      sourceUpdatedAt: r.last_updated || null,
    };
  }

  // Pull in any extras the owner pinned that are not already in the top set.
  const missing = (cfg.extras || []).filter((id) => !coins[id] && !(cfg.exclude || []).includes(id));
  if (missing.length) {
    try {
      const url2 = `${CG}/coins/markets?vs_currency=usd&ids=${encodeURIComponent(missing.join(','))}` +
        `&sparkline=false&price_change_percentage=1h,24h,7d`;
      const extraRows = await jfetch(url2, { headers: cgHeaders() });
      if (Array.isArray(extraRows)) {
        for (const r of extraRows) {
          if (!r || !r.id || coins[r.id]) continue;
          coins[r.id] = {
            id: r.id, symbol: r.symbol ? String(r.symbol).toUpperCase() : null, name: r.name || r.id,
            rank: n(r.market_cap_rank), priceUsd: n(r.current_price), marketCapUsd: n(r.market_cap),
            volume24Usd: n(r.total_volume), high24Usd: n(r.high_24h), low24Usd: n(r.low_24h),
            chg1hPct: n(r.price_change_percentage_1h_in_currency),
            chg24Pct: n(r.price_change_percentage_24h_in_currency),
            chg7dPct: n(r.price_change_percentage_7d_in_currency),
            athUsd: n(r.ath), athChangePct: n(r.ath_change_percentage),
            circulatingSupply: n(r.circulating_supply), maxSupply: n(r.max_supply),
            imageUrl: (typeof r.image === 'string' && /^https:\/\//.test(r.image)) ? r.image : null,
            sourceUpdatedAt: r.last_updated || null,
          };
        }
      }
    } catch { /* extras are best-effort; the top set still stands */ }
  }

  for (const id of (cfg.exclude || [])) delete coins[id];

  // Keep the top-N real movers (plus any explicitly pinned extras), by rank.
  const extras = new Set(cfg.extras || []);
  const ranked = Object.values(coins).sort((a, b) => (a.rank == null ? 1e9 : a.rank) - (b.rank == null ? 1e9 : b.rank));
  const kept = {};
  let keptTop = 0;
  for (const c of ranked) {
    if (extras.has(c.id)) { kept[c.id] = c; continue; }
    if (keptTop < cfg.topN) { kept[c.id] = c; keptTop++; }
  }

  // A per-coin momentum verdict from how 1h / 24h / 7d agree.
  for (const id of Object.keys(kept)) kept[id].verdict = verdict(kept[id]);
  return kept;
}

function verdict(c) {
  const a = c.chg1hPct, b = c.chg24Pct, d = c.chg7dPct;
  const signs = [a, b, d].filter((v) => v != null).map((v) => Math.sign(v));
  if (!signs.length) return 'unknown';
  if (signs.every((s) => s > 0)) return 'up-trend';
  if (signs.every((s) => s < 0)) return 'down-trend';
  if (signs.filter((s) => s > 0).length >= 2 && a != null && a > 0) return 'turning-up';
  if (signs.filter((s) => s < 0).length >= 2 && a != null && a < 0) return 'turning-down';
  const flat = [a, b, d].every((v) => v == null || Math.abs(v) < 0.5);
  return flat ? 'flat' : 'mixed';
}

// ---- diff & events -------------------------------------------------------
// A major coin's signals: price move this cycle, 24h threshold crossings,
// volume spike vs its own recent average, rank flip, and ATH proximity.
function diff(prev, cur, volHistory) {
  const events = [];
  const push = (sev, kind, msg, data) => events.push({ at: nowIso(), coin: cur.id, symbol: cur.symbol, label: cur.name, sev, kind, msg, data });
  if (!prev) { push('info', 'baseline', `${cur.symbol || cur.id}: baseline recorded`, null); return events; }

  // 1) Price move since the previous cycle.
  if (prev.priceUsd && cur.priceUsd) {
    const chg = (cur.priceUsd / prev.priceUsd - 1) * 100;
    if (Math.abs(chg) >= 3) {
      push('critical', 'price', `${cur.symbol} ${prev.priceUsd} -> ${cur.priceUsd} (${chg.toFixed(2)}% this cycle)`,
        { from: prev.priceUsd, to: cur.priceUsd, chgPct: +chg.toFixed(2) });
    } else if (Math.abs(chg) >= 1.5) {
      push('warn', 'price', `${cur.symbol} ${prev.priceUsd} -> ${cur.priceUsd} (${chg.toFixed(2)}% this cycle)`,
        { from: prev.priceUsd, to: cur.priceUsd, chgPct: +chg.toFixed(2) });
    }
  }

  // 2) 24h move crossing a significant threshold (not every cycle, only a cross).
  if (prev.chg24Pct != null && cur.chg24Pct != null) {
    const bands = [-10, -5, 5, 10];
    for (const band of bands) {
      const before = prev.chg24Pct >= band, after = cur.chg24Pct >= band;
      if (before !== after) {
        push(Math.abs(band) >= 10 ? 'critical' : 'warn', 'band',
          `${cur.symbol} 24h move crossed ${band > 0 ? '+' : ''}${band}% (now ${cur.chg24Pct.toFixed(1)}%)`,
          { band, chg24Pct: cur.chg24Pct });
        break;
      }
    }
  }

  // 3) Volume spike vs this coin's own recent average.
  if (cur.volume24Usd != null && volHistory && volHistory.length >= 4) {
    const avg = volHistory.reduce((s, v) => s + v, 0) / volHistory.length;
    if (avg > 0 && cur.volume24Usd / avg >= 2) {
      push('warn', 'volume', `${cur.symbol} 24h volume ${Math.round(cur.volume24Usd / avg * 100 - 100)}% above its recent average`,
        { now: cur.volume24Usd, recentAvg: Math.round(avg) });
    }
  }

  // 4) Rank flip.
  if (prev.rank != null && cur.rank != null && prev.rank !== cur.rank) {
    push(cur.rank <= 3 || prev.rank <= 3 ? 'warn' : 'info', 'rank',
      `${cur.symbol} rank ${prev.rank} -> ${cur.rank}`, { from: prev.rank, to: cur.rank });
  }

  // 5) Momentum verdict change.
  if (prev.verdict && cur.verdict && prev.verdict !== cur.verdict) {
    push('info', 'regime', `${cur.symbol} momentum ${prev.verdict} -> ${cur.verdict}`);
  }

  // 6) Approaching / at all-time high.
  if (cur.athChangePct != null && (prev.athChangePct == null || prev.athChangePct < -2) && cur.athChangePct >= -2) {
    push('warn', 'ath', `${cur.symbol} within ${Math.abs(cur.athChangePct).toFixed(1)}% of its all-time high`, { athChangePct: cur.athChangePct });
  }

  return events;
}

// ---- cycle state ---------------------------------------------------------
let _timer = null;
let _intervalMs = DEFAULT_INTERVAL_MS;
let _nextRunAt = null;
let _running = false;

function loadState() { return readJson(STATE_FILE, {}) || {}; }

async function cycle() {
  if (_running) return { skipped: true, reason: 'already running' };
  _running = true;
  const started = Date.now();
  const summary = { at: nowIso(), coins: 0, events: 0, symbols: [] };
  try {
    const cfg = config();
    const coins = await fetchTop(cfg);
    const prevState = loadState();
    const nextState = {};
    const allEvents = [];

    for (const id of Object.keys(coins)) {
      const cur = coins[id];
      const prev = prevState[id] || null;
      const volHist = (prev && Array.isArray(prev.volHistory)) ? prev.volHistory.slice(-VOL_HISTORY_LEN) : [];
      const evs = diff(prev, cur, volHist);
      for (const e of evs) appendJsonlCapped(EVENTS_FILE, e, 2 * 1024 * 1024);
      allEvents.push(...evs);

      const volHistory = cur.volume24Usd != null ? [...volHist, cur.volume24Usd].slice(-VOL_HISTORY_LEN) : volHist;
      nextState[id] = { ...cur, at: nowIso(), volHistory };
    }

    writeJsonAtomic(STATE_FILE, nextState);

    // One compact history line per cycle covering every coin.
    const compact = Object.keys(coins).map((id) => ({
      id,
      priceUsd: coins[id].priceUsd,
      chg24Pct: coins[id].chg24Pct,
      volume24Usd: coins[id].volume24Usd,
      rank: coins[id].rank,
    }));
    appendJsonlCapped(SNAP_FILE, { at: nowIso(), coins: compact }, 8 * 1024 * 1024);

    const hb = readJson(HEARTBEAT_FILE, {}) || {};
    writeJsonAtomic(HEARTBEAT_FILE, {
      lastRunAt: nowIso(),
      lastError: null,
      cycles: (hb.cycles || 0) + 1,
      lastDurationMs: Date.now() - started,
      coinCount: Object.keys(coins).length,
    });
    summary.coins = Object.keys(coins).length;
    summary.events = allEvents.length;
    summary.symbols = Object.values(coins).slice(0, 5).map((c) => c.symbol);
  } catch (e) {
    const hb = readJson(HEARTBEAT_FILE, {}) || {};
    writeJsonAtomic(HEARTBEAT_FILE, { ...hb, lastRunAt: nowIso(), lastError: e.message });
    summary.error = e.message;
  } finally {
    _running = false;
  }
  return summary;
}

// ---- read views ----------------------------------------------------------
function ageMs() {
  const hb = readJson(HEARTBEAT_FILE, {}) || {};
  if (!hb.lastRunAt) return null;
  return Date.now() - new Date(hb.lastRunAt).getTime();
}

function status() {
  const hb = readJson(HEARTBEAT_FILE, {}) || {};
  const state = loadState();
  const coins = Object.values(state)
    .sort((a, b) => (a.rank == null ? 1e9 : a.rank) - (b.rank == null ? 1e9 : b.rank))
    .map((c) => ({
      id: c.id,
      symbol: c.symbol,
      name: c.name,
      rank: c.rank,
      priceUsd: c.priceUsd,
      chg1hPct: c.chg1hPct,
      chg24Pct: c.chg24Pct,
      chg7dPct: c.chg7dPct,
      volume24Usd: c.volume24Usd,
      marketCapUsd: c.marketCapUsd,
      athChangePct: c.athChangePct,
      verdict: c.verdict,
      imageUrl: c.imageUrl || null,
      updatedAt: c.at,
    }));
  const age = ageMs();
  return {
    ok: true,
    running: !!_timer,
    intervalMs: _intervalMs,
    nextRunAt: _nextRunAt,
    lastRunAt: hb.lastRunAt || null,
    lastError: hb.lastError || null,
    cycles: hb.cycles || 0,
    stale: age != null ? age > STALE_AFTER_MS : null,
    coinCount: coins.length,
    config: config(),
    coins,
  };
}

function health() {
  const hb = readJson(HEARTBEAT_FILE, {}) || {};
  return {
    ok: !!hb.lastRunAt && !hb.lastError,
    running: !!_timer,
    intervalMs: _intervalMs,
    lastRunAt: hb.lastRunAt || null,
    lastError: hb.lastError || null,
    cycles: hb.cycles || 0,
    coinCount: hb.coinCount || 0,
    nextRunAt: _nextRunAt,
  };
}

function coinDetail(id) {
  const key = String(id || '').trim().toLowerCase();
  const state = loadState();
  const latest = state[key] || null;
  if (!latest) return null;
  let history = [];
  try {
    const lines = fs.readFileSync(SNAP_FILE, 'utf8').split('\n').filter(Boolean);
    history = lines
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .map((snap) => {
        const c = (snap.coins || []).find((x) => x.id === key);
        return c ? { at: snap.at || null, priceUsd: c.priceUsd, chg24Pct: c.chg24Pct, volume24Usd: c.volume24Usd, rank: c.rank } : null;
      })
      .filter(Boolean)
      .slice(-MAX_HISTORY_CYCLES);
  } catch { /* no history */ }
  return { latest, history };
}

function alerts(limit) {
  const lim = Math.max(1, Math.min(limit || 40, MAX_EVENTS_RETURNED));
  let out = [];
  try {
    const lines = fs.readFileSync(EVENTS_FILE, 'utf8').split('\n').filter(Boolean);
    out = lines.slice(-lim)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .reverse();
  } catch { /* no events yet */ }
  return out;
}

// ---- scheduler -----------------------------------------------------------
function start({ intervalMs } = {}) {
  if (process.env.COIN_BOTS === 'off') return { running: false, disabled: true };
  if (_timer) return { running: true, alreadyScheduled: true, intervalMs: _intervalMs };
  _intervalMs = Math.max(90 * 1000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
  ensureDir();
  if (!readJson(CONFIG_FILE, null)) writeJsonAtomic(CONFIG_FILE, DEFAULT_CONFIG);
  const tick = async () => {
    try { await cycle(); } catch { /* recorded in heartbeat */ }
    _nextRunAt = new Date(Date.now() + _intervalMs).toISOString();
    _timer = setTimeout(tick, _intervalMs);
    if (typeof _timer.unref === 'function') _timer.unref();
  };
  // First pass shortly after boot so the page has data quickly.
  _timer = setTimeout(tick, 9000);
  if (typeof _timer.unref === 'function') _timer.unref();
  _nextRunAt = new Date(Date.now() + 9000).toISOString();
  return { running: true, intervalMs: _intervalMs };
}

function stopScheduler() {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  return { running: false };
}

module.exports = {
  start,
  stopScheduler,
  cycle,
  status,
  health,
  coin: coinDetail,
  alerts,
  config,
  saveConfig,
  DATA_DIR,
  DEFAULT_INTERVAL_MS,
};
