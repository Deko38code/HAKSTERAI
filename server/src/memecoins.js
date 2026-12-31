'use strict';

/**
 * memecoins — owner-only memecoin terminal for haksterai.com's admin.
 *
 * Owner (2026-11-30): "lets build a memcoin add on to haksterai.com admin real
 * deal for trading and makeing top dollar".
 *
 * WHAT THIS IS, HONESTLY:
 *   - Real market data: DexScreener public API for token/pair discovery, price,
 *     liquidity, 24h volume, buy/sell counts, price change and FDV. Jupiter's
 *     public lite-api for real, executable Solana swap QUOTES (no key, no login).
 *   - Real accounting: a watchlist and a positions book that mark to the live
 *     price on every read and compute unrealised P&L from what the owner entered.
 *   - It does NOT sign or broadcast a swap. Execution needs a funded wallet key;
 *     that is a separate, deliberate step (§22.4 spirit, §45). `/quote` returns a
 *     real route so the owner can execute elsewhere; nothing here spends money.
 *   - Nothing is presented as working that is not: a value that could not be read
 *     is `null` and a failed section says `unavailable` (§10, §13, §50.1).
 *   - Memecoins are high-risk and most go to zero. This tool surfaces data and
 *     does the arithmetic; it never promises a profit and never invents one.
 *
 * RULES IT FOLLOWS:
 *   - Owner-only: mounted behind `requireOwnerForbidden` (403 to every stranger,
 *     §34), so no one can even map the route.
 *   - Its own data dir only: server/data/memecoins/ (§16). Atomic writes.
 *   - Read-only market APIs, cached to respect rate limits — one shared in-memory
 *     cache, never a hammer loop. Disabled scheduler-free: no background timer.
 *   - Never restarts anything (§37, §45). Never prints a token, key or secret
 *     (§9, §23, §31) — there are none to print: these endpoints need no auth.
 */

const fs = require('fs');
const path = require('path');
const tokenSafety = require('./tokenSafety');

const DATA_DIR = path.join(__dirname, '..', 'data', 'memecoins');
const WATCH_FILE = path.join(DATA_DIR, 'watch.json');
const POS_FILE = path.join(DATA_DIR, 'positions.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEX = 'https://api.dexscreener.com';
const JUP = 'https://lite-api.jup.ag/swap/v1';

const SECRETS_FILE = path.join(require('os').homedir(), '.secrets.env');

// Owner's silent secret store (~/.secrets.env, mode 600). Read at call time so a
// rotated key is picked up without a restart, and never echoed. A missing file
// or missing name simply means a keyless request — the public DexScreener
// endpoints need no auth, so behaviour is unchanged when no key is present.
function readSecretsFile() {
  const out = {};
  let raw = '';
  try { raw = fs.readFileSync(SECRETS_FILE, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

// DexScreener's official API takes a Bearer token on every request. Store
// first, environment second (§23) so a frozen pm2 env cannot shadow a token the
// owner has already rotated. An absent key returns {} — the request stays
// exactly as it was before this key existed.
function dexHeaders() {
  let key = '';
  try { key = String(readSecretsFile().DEXSCREENER_API_KEY || '').trim(); } catch { /* keyless */ }
  if (!key) key = String(process.env.DEXSCREENER_API_KEY || '').trim();
  return key ? { authorization: `Bearer ${key}` } : {};
}

const TTL = {
  trending: 60 * 1000,   // token-profiles is 60 req/min; one shared snapshot
  token: 15 * 1000,      // pairs endpoint is generous; 15 s is plenty fresh
  search: 20 * 1000,
  quote: 8 * 1000,
};
const DEX_BATCH_MAX = 30; // /latest/dex/tokens/ accepts up to 30 addresses

// ---- fs helpers ----------------------------------------------------------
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

// ---- fetch with a bounded timeout ---------------------------------------
async function fetchJson(url, ms = 10000) {
  const res = await fetch(url, {
    headers: { 'accept': 'application/json', ...dexHeaders() },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error('http ' + res.status);
  return res.json();
}

// ---- tiny TTL cache (one shared snapshot per key) ------------------------
const _cache = new Map();
async function cached(key, ttlMs, fn) {
  const now = Date.now();
  const hit = _cache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value;
  const value = await fn();
  _cache.set(key, { at: now, value });
  return value;
}

// ---- normalisation -------------------------------------------------------

// PURE: collapse one DexScreener pair into the compact shape the UI uses.
// Returns null for anything that is not a usable pair. Never throws.
function normalizePair(p) {
  if (!p || typeof p !== 'object') return null;
  const liq = (p.liquidity && Number(p.liquidity.usd)) || 0;
  const vol = p.volume || {};
  const tx = p.txns || {};
  const h24 = tx.h24 || {};
  const chg = p.priceChange || {};
  const base = p.baseToken || {};
  const quote = p.quoteToken || {};
  const info = p.info || {};
  return {
    chain: p.chainId || null,
    dex: p.dexId || null,
    pairAddress: p.pairAddress || null,
    url: p.url || null,
    symbol: base.symbol || null,
    name: base.name || null,
    address: base.address || null,
    quoteSymbol: quote.symbol || null,
    priceUsd: p.priceUsd != null ? Number(p.priceUsd) : null,
    priceNative: p.priceNative != null ? Number(p.priceNative) : null,
    liquidityUsd: liq ? Math.round(liq) : 0,
    fdv: p.fdv != null ? Number(p.fdv) : null,
    marketCap: p.marketCap != null ? Number(p.marketCap) : null,
    vol24: vol.h24 != null ? Number(vol.h24) : null,
    vol6: vol.h6 != null ? Number(vol.h6) : null,
    vol1: vol.h1 != null ? Number(vol.h1) : null,
    buys24: h24.buys != null ? Number(h24.buys) : null,
    sells24: h24.sells != null ? Number(h24.sells) : null,
    chg: {
      m5: chg.m5 != null ? Number(chg.m5) : null,
      h1: chg.h1 != null ? Number(chg.h1) : null,
      h6: chg.h6 != null ? Number(chg.h6) : null,
      h24: chg.h24 != null ? Number(chg.h24) : null,
    },
    createdAt: p.pairCreatedAt != null ? Number(p.pairCreatedAt) : null,
    imageUrl: (info.imageUrl) || null,
    websites: Array.isArray(info.websites) ? info.websites.map((w) => w && w.url).filter(Boolean).slice(0, 3) : [],
    socials: Array.isArray(info.socials) ? info.socials.map((s) => s && s.type).filter(Boolean).slice(0, 6) : [],
  };
}

// PURE: rank a list of normalised pairs, keeping the most liquid pair per token.
// Sorting is by 24h volume desc, then liquidity desc.
function rankPairs(pairs) {
  const byToken = new Map();
  for (const p of pairs) {
    if (!p || !p.address) continue;
    const key = (p.chain || '') + ':' + p.address;
    const prev = byToken.get(key);
    if (!prev || (p.liquidityUsd || 0) > (prev.liquidityUsd || 0)) byToken.set(key, p);
  }
  return [...byToken.values()].sort((a, b) => (b.vol24 || 0) - (a.vol24 || 0) || (b.liquidityUsd || 0) - (a.liquidityUsd || 0));
}

// PURE: unrealised P&L for one position against a live price.
// entryPriceUsd * qty = cost basis. Missing price -> nulls, never a fake zero.
function computePnl(position, livePriceUsd) {
  const qty = Number(position && position.qty);
  const entry = Number(position && position.entryPriceUsd);
  const price = livePriceUsd != null ? Number(livePriceUsd) : null;
  const hasBasis = isFinite(qty) && qty > 0 && isFinite(entry) && entry >= 0;
  const costUsd = hasBasis ? qty * entry : null;
  if (price == null || !isFinite(price) || !hasBasis) {
    return { priceUsd: price, valueUsd: null, costUsd, pnlUsd: null, pnlPct: null };
  }
  const valueUsd = qty * price;
  const pnlUsd = valueUsd - costUsd;
  const pnlPct = costUsd > 0 ? (pnlUsd / costUsd) * 100 : null;
  return { priceUsd: price, valueUsd, costUsd, pnlUsd, pnlPct };
}

// PURE: validate a new/edited position before it is written. Returns
// { ok, error?, value? }. Never trusts the client.
function validatePositionInput(body) {
  const b = body || {};
  const chain = String(b.chain || '').trim().toLowerCase();
  const address = String(b.address || '').trim();
  const symbol = String(b.symbol || '').trim().slice(0, 24);
  const qty = Number(b.qty);
  const entryPriceUsd = Number(b.entryPriceUsd);
  if (!chain) return { ok: false, error: 'chain required' };
  if (!address || address.length < 8) return { ok: false, error: 'token address required' };
  if (!isFinite(qty) || qty <= 0) return { ok: false, error: 'qty must be a positive number' };
  if (!isFinite(entryPriceUsd) || entryPriceUsd < 0) return { ok: false, error: 'entryPriceUsd must be a non-negative number' };
  return {
    ok: true,
    value: {
      chain,
      address,
      symbol: symbol || null,
      qty,
      entryPriceUsd,
      note: String(b.note || '').trim().slice(0, 200) || null,
    },
  };
}

function newId(prefix) {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

// ---- DexScreener reads ---------------------------------------------------

async function pairsForAddresses(addresses) {
  const out = [];
  for (let i = 0; i < addresses.length; i += DEX_BATCH_MAX) {
    const batch = addresses.slice(i, i + DEX_BATCH_MAX);
    try {
      const d = await fetchJson(`${DEX}/latest/dex/tokens/${batch.join(',')}`);
      for (const p of (d.pairs || [])) {
        const n = normalizePair(p);
        if (n) out.push(n);
      }
    } catch { /* one bad batch degrades this call, not the whole list */ }
  }
  return out;
}

// New & boosted tokens from the public profile/boost feeds, enriched with live
// pair stats and ranked by 24h volume. Honest label: these are newly-profiled
// tokens, not a curated "best" list — memecoins here are untested and risky.
async function trending(limit = 40) {
  const snap = await cached('trending', TTL.trending, async () => {
    const seen = new Set();
    const addresses = [];
    for (const feed of ['token-profiles', 'token-boosts']) {
      try {
        const list = await fetchJson(`${DEX}/${feed}/latest/v1`);
        for (const t of (Array.isArray(list) ? list : [])) {
          const a = t && t.tokenAddress;
          if (a && !seen.has(a)) { seen.add(a); addresses.push(a); }
        }
      } catch { /* feed optional */ }
    }
    if (!addresses.length) return [];
    const pairs = await pairsForAddresses(addresses.slice(0, 90));
    return rankPairs(pairs);
  });
  return snap.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
}

async function search(q, limit = 30) {
  const query = String(q || '').trim();
  if (!query) return [];
  return cached('search:' + query.toLowerCase(), TTL.search, async () => {
    const d = await fetchJson(`${DEX}/latest/dex/search?q=${encodeURIComponent(query)}`);
    const pairs = (d.pairs || []).map(normalizePair).filter(Boolean);
    return rankPairs(pairs).slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  });
}

async function token(chain, address) {
  const a = String(address || '').trim();
  const c = String(chain || '').trim().toLowerCase();
  if (!a) throw new Error('address required');
  return cached('token:' + c + ':' + a, TTL.token, async () => {
    const d = await fetchJson(`${DEX}/latest/dex/tokens/${a}`);
    let pairs = (d.pairs || []).map(normalizePair).filter(Boolean);
    if (c) pairs = pairs.filter((p) => p.chain === c);
    return rankPairs(pairs).slice(0, 12);
  });
}

// Real, executable Solana swap quote (read-only). amount is in the INPUT
// token's smallest unit (lamports for SOL = 1e9, USDC = 1e6).
async function quote({ inputMint, outputMint, amount, slippageBps }) {
  const inp = String(inputMint || '').trim();
  const out = String(outputMint || '').trim();
  const amt = String(amount || '').trim();
  const slip = Math.max(1, Math.min(5000, Number(slippageBps) || 50));
  if (!inp || !out || !/^\d+$/.test(amt) || amt === '0') throw new Error('inputMint, outputMint and a positive integer amount are required');
  const key = 'quote:' + inp + ':' + out + ':' + amt + ':' + slip;
  return cached(key, TTL.quote, async () => {
    const url = `${JUP}/quote?inputMint=${encodeURIComponent(inp)}&outputMint=${encodeURIComponent(out)}&amount=${amt}&slippageBps=${slip}`;
    const d = await fetchJson(url, 12000);
    return {
      inputMint: d.inputMint || inp,
      outputMint: d.outputMint || out,
      inAmount: d.inAmount || amt,
      outAmount: d.outAmount || null,
      otherAmountThreshold: d.otherAmountThreshold || null,
      // Jupiter returns priceImpactPct as a FRACTION string (0.000027 = 0.0027%),
      // despite the name. Convert to a percent here so every consumer sees "%".
      priceImpactPct: d.priceImpactPct != null ? Number(d.priceImpactPct) * 100 : null,
      slippageBps: d.slippageBps != null ? Number(d.slippageBps) : slip,
      swapUsdValue: d.swapUsdValue != null ? Number(d.swapUsdValue) : null,
      route: (d.routePlan || []).map((leg) => ({ label: leg.swapInfo && leg.swapInfo.label, percent: leg.percent })),
      note: 'Quote only — nothing is signed or sent. Execute from a wallet you control.',
    };
  });
}

// ---- watchlist -----------------------------------------------------------
function getWatch() {
  const arr = readJson(WATCH_FILE, []);
  return Array.isArray(arr) ? arr : [];
}
async function addWatch(body) {
  const b = body || {};
  const chain = String(b.chain || '').trim().toLowerCase();
  const address = String(b.address || '').trim();
  if (!chain || !address) throw new Error('chain and address required');
  const list = getWatch();
  if (list.some((w) => w.chain === chain && w.address === address)) return { ok: true, dupe: true, watch: list };
  // Watching is read-only, so a risky contract is recorded rather than refused —
  // the verdict rides along on the row so the list shows what it is. A check
  // that cannot reach a source records 'unknown' and never blocks the add.
  let safety = null;
  try {
    const v = await tokenSafety.check(chain, address);
    safety = { verdict: v.verdict, score: v.score, blockers: (v.blockers || []).map((x) => x.code), checkedAt: v.checkedAt };
  } catch { /* degrade: watch still works */ }
  const row = {
    id: newId('w'),
    chain,
    address,
    symbol: String(b.symbol || '').trim().slice(0, 24) || null,
    // A note is optional on the way in and editable afterwards; absent means
    // null rather than '' so the page can tell "no note" from "blanked".
    ...(cleanNote(b.note) ? { note: cleanNote(b.note), noteAt: new Date().toISOString() } : {}),
    addedAt: new Date().toISOString(),
    ...(safety ? { safety } : {}),
  };
  const next = [row, ...list].slice(0, 500);
  writeJsonAtomic(WATCH_FILE, next);
  return { ok: true, added: row, watch: await watchWithPrices() };
}
// The operator's own words on why a token is watched. Kept on the row, so it
// survives a restart with the rest of the watchlist and is never touched by a
// price refresh. Blank clears it; the cap is a guard on the JSON file, not a
// restriction on what is worth writing down.
function cleanNote(note) {
  const t = String(note == null ? '' : note).replace(/\s+/g, ' ').trim().slice(0, 280);
  return t || null;
}
function setWatchNote(id, note) {
  const list = getWatch();
  const i = list.findIndex((w) => w.id === id);
  if (i === -1) throw new Error('no such watch row');
  const text = cleanNote(note);
  const next = list.slice();
  next[i] = { ...next[i], note: text, noteAt: text ? new Date().toISOString() : null };
  writeJsonAtomic(WATCH_FILE, next);
  return { ok: true, row: next[i] };
}
function removeWatch(id) {
  const list = getWatch();
  const next = list.filter((w) => w.id !== id);
  writeJsonAtomic(WATCH_FILE, next);
  return { ok: true, removed: list.length - next.length, watch: next };
}
async function watchWithPrices() {
  const list = getWatch();
  if (!list.length) return [];
  const addresses = [...new Set(list.map((w) => w.address))];
  let pairs = [];
  try { pairs = await pairsForAddresses(addresses); } catch { /* degrade */ }
  const best = new Map();
  for (const p of pairs) {
    const k = (p.chain || '') + ':' + p.address;
    const prev = best.get(k);
    if (!prev || (p.liquidityUsd || 0) > (prev.liquidityUsd || 0)) best.set(k, p);
  }
  return list.map((w) => {
    const p = best.get(w.chain + ':' + w.address) || null;
    return { ...w, live: p || null };
  });
}

// ---- positions -----------------------------------------------------------
function getPositions() {
  const arr = readJson(POS_FILE, []);
  return Array.isArray(arr) ? arr : [];
}
// Opening a position is the only place money actually leaves, so this is the
// one write that consults the contract. A contract that can take the buy and
// refuse the sell (live mint/freeze authority, honeypot, pausable transfers,
// unlocked LP) is REFUSED unless the operator passes forceRisk:true and the
// row records that they did. A source that will not answer is 'unknown' and
// never blocks — our own network failure must not stop the owner trading.
async function addPosition(body) {
  const v = validatePositionInput(body);
  if (!v.ok) throw new Error(v.error);
  const b = body || {};

  let safety = null;
  try {
    safety = await tokenSafety.check(v.value.chain, v.value.address);
  } catch { /* degrade to no verdict */ }

  const forced = b.forceRisk === true;
  if (safety && safety.verdict === 'danger' && !forced) {
    const why = (safety.blockers || []).map((x) => x.label).join('; ') || 'blocking risk';
    const err = new Error('Refused — this contract can take the money: ' + why +
      '. Re-send with forceRisk:true only if you accept that the exit can be switched off.');
    err.code = 'SAFETY_BLOCK';
    err.safety = safety;
    err.status = 400;
    throw err;
  }

  const list = getPositions();
  const row = {
    id: newId('p'),
    ...v.value,
    openedAt: new Date().toISOString(),
    ...(safety ? {
      safety: {
        verdict: safety.verdict,
        score: safety.score,
        blockers: (safety.blockers || []).map((x) => x.code),
        checkedAt: safety.checkedAt,
        ...(forced ? { forced: true } : {}),
      },
    } : {}),
  };
  const next = [row, ...list].slice(0, 1000);
  writeJsonAtomic(POS_FILE, next);
  return { ok: true, added: row, ...(safety ? { safety: { verdict: safety.verdict, score: safety.score, blockers: safety.blockers } } : {}) };
}
function removePosition(id) {
  const list = getPositions();
  const next = list.filter((p) => p.id !== id);
  writeJsonAtomic(POS_FILE, next);
  return { ok: true, removed: list.length - next.length };
}

// Mark the whole book to the live price. One pairs call per distinct address.
async function positionsMarked() {
  const list = getPositions();
  if (!list.length) return { positions: [], totals: { costUsd: 0, valueUsd: 0, pnlUsd: 0, pnlPct: null, count: 0 } };
  const addresses = [...new Set(list.map((p) => p.address))];
  let pairs = [];
  try { pairs = await pairsForAddresses(addresses); } catch { /* degrade to null prices */ }
  const best = new Map();
  for (const p of pairs) {
    const k = (p.chain || '') + ':' + p.address;
    const prev = best.get(k);
    if (!prev || (p.liquidityUsd || 0) > (prev.liquidityUsd || 0)) best.set(k, p);
  }
  let costUsd = 0, valueUsd = 0, anyPnl = false, priced = 0;
  const positions = list.map((pos) => {
    const live = best.get(pos.chain + ':' + pos.address) || null;
    const pnl = computePnl(pos, live ? live.priceUsd : null);
    if (pnl.costUsd != null) costUsd += pnl.costUsd;
    if (pnl.valueUsd != null) { valueUsd += pnl.valueUsd; priced++; }
    if (pnl.pnlUsd != null) anyPnl = true;
    return { ...pos, live: live || null, pnl };
  });
  const pnlUsd = priced ? valueUsd - costUsd : null;
  const pnlPct = priced && costUsd > 0 ? ((valueUsd - costUsd) / costUsd) * 100 : null;
  return {
    positions,
    totals: {
      costUsd: +costUsd.toFixed(2),
      valueUsd: priced ? +valueUsd.toFixed(2) : null,
      pnlUsd: anyPnl && pnlUsd != null ? +pnlUsd.toFixed(2) : null,
      pnlPct: pnlPct != null ? +pnlPct.toFixed(2) : null,
      count: list.length,
      priced,
    },
  };
}

// ---- on/off switch -------------------------------------------------------
// Owner (2026-11-30): "add off on switch if get cpu heavy feel me".
//
// The switch is persisted on disk and enforced HERE, on the routes, not in the
// page. Switched off, this module answers every data route with 503 and makes
// zero outbound calls, so the terminal costs nothing — no DexScreener/Jupiter
// traffic, no JSON parsing, no timers. Switched on it behaves exactly as before.
// State survives a restart because it lives in server/data/memecoins/state.json.
function getState() {
  const s = readJson(STATE_FILE, null);
  if (!s || typeof s !== 'object' || typeof s.enabled !== 'boolean') {
    // No file yet: the terminal has always been on, so that is the honest default.
    return { enabled: true, updatedAt: null, note: null, defaulted: true };
  }
  return { enabled: s.enabled === true, updatedAt: s.updatedAt || null, note: s.note || null, defaulted: false };
}

function setEnabled(enabled, note) {
  const next = {
    enabled: enabled === true,
    updatedAt: new Date().toISOString(),
    note: String(note == null ? '' : note).trim().slice(0, 200) || null,
  };
  writeJsonAtomic(STATE_FILE, next);
  return { ...next, defaulted: false };
}

// Free host reading — two syscalls, no process spawned — so the operator can see
// WHY it feels heavy before flipping the switch (§10: a measured number, not a guess).
function hostReading() {
  const os = require('os');
  const cpus = (os.cpus() || []).length || 1;
  const la = os.loadavg();
  const total = os.totalmem() || 1;
  return {
    load1: Math.round(la[0] * 100) / 100,
    load5: Math.round(la[1] * 100) / 100,
    cpus,
    // per-core load >= 0.9 is "heavy" in the same sense the run gate uses.
    pressure: la[0] / cpus >= 0.9,
    memUsedPct: Math.round(((total - os.freemem()) / total) * 100),
  };
}

// ---- route mount ---------------------------------------------------------
// Follows the adBots.mount pattern: index.js calls this once with its owner gate
// so every route here is owner-only (§34). No route is public.
function mount(app, opts) {
  const o = opts || {};
  const gate = o.requireOwnerForbidden || ((_req, res) => res.status(403).json({ error: 'forbidden' }));
  // Read through a seam so the probe can exercise both positions of the switch
  // without writing a state file into the live data dir.
  const stateOf = typeof o.stateOf === 'function' ? o.stateOf : getState;
  const whenEnabled = (_req, res, next) => {
    if (stateOf().enabled) return next();
    return res.status(503).json({
      error: 'memecoin terminal is switched off',
      disabled: true,
      hint: 'Switch it back on in the terminal header when the host is not busy.',
    });
  };
  const j = (fn) => async (req, res) => {
    try { res.setHeader('Cache-Control', 'no-store'); res.json(await fn(req)); }
    catch (e) { res.status(400).json({ error: String((e && e.message) || 'error').slice(0, 200) }); }
  };

  // The switch itself: readable and settable even while the terminal is off,
  // otherwise it could never be switched back on.
  app.get('/api/admin/memecoins/state', gate, j(async () => ({ at: new Date().toISOString(), state: stateOf(), host: hostReading() })));
  app.post('/api/admin/memecoins/state', gate, j(async (req) => {
    const b = req.body || {};
    if (typeof b.enabled !== 'boolean') throw new Error('enabled must be true or false');
    return { at: new Date().toISOString(), state: setEnabled(b.enabled, b.note), host: hostReading() };
  }));

  app.get('/api/admin/memecoins/trending', gate, whenEnabled, j(async (req) => ({ at: new Date().toISOString(), tokens: await trending(req.query.limit) })));
  app.get('/api/admin/memecoins/search', gate, whenEnabled, j(async (req) => ({ at: new Date().toISOString(), tokens: await search(req.query.q, req.query.limit) })));
  app.get('/api/admin/memecoins/token', gate, whenEnabled, j(async (req) => ({ at: new Date().toISOString(), pairs: await token(req.query.chain, req.query.address) })));
  app.get('/api/admin/memecoins/quote', gate, whenEnabled, j(async (req) => ({ at: new Date().toISOString(), quote: await quote(req.query) })));
  // Pre-buy contract safety. Deliberately NOT behind whenEnabled: the switch
  // parks heavy polling while the host is busy, but this is two small reads and
  // it must be available exactly when you are about to buy. `?force=1` bypasses
  // the 60 s cache.
  app.get('/api/admin/memecoins/safety', gate, j(async (req) => ({
    at: new Date().toISOString(),
    safety: await tokenSafety.check(req.query.chain, req.query.address, { force: String(req.query.force || '') === '1' }),
  })));
  app.get('/api/admin/memecoins/watch', gate, whenEnabled, j(async () => ({ at: new Date().toISOString(), watch: await watchWithPrices() })));
  app.post('/api/admin/memecoins/watch', gate, whenEnabled, j(async (req) => addWatch(req.body)));
  // Not behind whenEnabled: a note is a disk write with no outbound call, and it
  // must stay editable while the terminal is parked.
  app.patch('/api/admin/memecoins/watch/:id', gate, j(async (req) => setWatchNote(req.params.id, (req.body || {}).note)));
  app.delete('/api/admin/memecoins/watch/:id', gate, whenEnabled, j(async (req) => removeWatch(req.params.id)));
  app.get('/api/admin/memecoins/positions', gate, whenEnabled, j(async () => ({ at: new Date().toISOString(), ...(await positionsMarked()) })));
  app.post('/api/admin/memecoins/positions', gate, whenEnabled, j(async (req) => addPosition(req.body)));
  app.delete('/api/admin/memecoins/positions/:id', gate, whenEnabled, j(async (req) => removePosition(req.params.id)));
}

module.exports = {
  mount,
  // on/off switch:
  getState,
  setEnabled,
  hostReading,
  // pure helpers (probe-tested, no network):
  normalizePair,
  rankPairs,
  computePnl,
  validatePositionInput,
  // data reads:
  trending,
  search,
  token,
  quote,
  watchWithPrices,
  positionsMarked,
  getWatch,
  setWatchNote,
  getPositions,
  // contract safety (GoPlus + rugcheck): used here and by the kimchi watcher
  checkSafety: tokenSafety.check,
};
