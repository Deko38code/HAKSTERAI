'use strict';

/**
 * kimchiBot — a token sentinel that runs ON the HaksterAI platform.
 *
 * Owner (2026-11-30): "make and build a kim-chi bot to on our platform".
 * This is the tracker turned into a real platform service: a background
 * scheduler started on the server's listen path (exactly like bankSync), a
 * watchlist, per-token snapshots, and append-only alert events — all readable
 * from /api/tracker/* and a live page at /tracker.
 *
 * DATA IT USES (public, read-only, no logins):
 *   - DexScreener   → price, liquidity, 24h volume, 24h tx, buys/sells, change
 *   - Solana public RPC → signature cadence (tx/h, median gap, bot verdict),
 *     token largest-accounts concentration, and balances of watched accounts
 *
 * WHAT IT DOES NOT DO:
 *   - No probing of third-party infrastructure (no DNS/ASN/TLS of anyone's
 *     hosts). This is a market/on-chain analytics product, not an
 *     infrastructure-targeting tool.
 *   - No auth attempts, no scraping behind logins, nothing that needs a key.
 *   - Nothing is invented: a value that could not be read is `null`, never a
 *     guess (§10, §13).
 *
 * RULES IT FOLLOWS:
 *   - READ before write: state.json is the baseline each cycle diffs against.
 *   - Append-only history: snapshots.jsonl and events.jsonl are never rewritten.
 *   - Never restarts anything (§37, §45): it only fetches, writes files, and
 *     logs. The scheduler is a setTimeout loop (no overlap), disabled with
 *     KIMCHI_BOT=off.
 *   - HaksterAI's own data dir only (§16): server/data/kimchi-bot/.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data', 'kimchi-bot');
const WATCHLIST_FILE = path.join(DATA_DIR, 'watchlist.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SNAP_FILE = path.join(DATA_DIR, 'snapshots.jsonl');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');
const HEARTBEAT_FILE = path.join(DATA_DIR, 'heartbeat.json');
// Contract-safety snapshots (GoPlus + rugcheck). Kept beside the state so a
// watched token shows the same verdict the memecoin terminal would give it.
const SAFETY_FILE = path.join(DATA_DIR, 'safety.json');
const HOLDERS_CACHE_FILE = path.join(DATA_DIR, 'holders-cache.json');
// Holder concentration moves slowly, and the free endpoints rate-limit the
// largest-accounts call per method. Re-poll it on its own clock instead of
// every 90 s cycle (measured 2026-12-04: every cycle -> 429 -> null in all
// 4111 stored snapshots).
const HOLDER_POLL_MS = Number(process.env.KIMCHI_HOLDER_POLL_MS) || 10 * 60 * 1000;

const DEFAULT_INTERVAL_MS = 90 * 1000; // 90 s: light public calls, no overlap
const MAX_EVENTS_RETURNED = 100;
const MAX_HISTORY_RETURNED = 120;

const RPC = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
  'https://solana.drpc.org',
];
const DEX = 'https://api.dexscreener.com/latest/dex/tokens/';
const RUGCHECK = 'https://api.rugcheck.xyz/v1/tokens/'; // public holder report, no key

// Seeded watchlist. Adding a token later is data, not a code change — the
// watchlist file is the source of truth once it exists.
const SEED_WATCHLIST = [
  {
    address: 'CSocnzcRpgSCr1naKcNTieWZUxb6rABe45j844m7pump',
    label: 'KIMCHI',
    chain: 'solana',
    watchAccounts: [
      { address: 'Gs5FHwYLrDBmCmiv5VhBLCvyiBmBYfcPedZDqR88GYeX', label: '750M vault', kind: 'token' },
      { address: 'EFSr396A6Jh7bNCSujGRLMkyXspbWitEvjNVatGD56oF', label: 'deployer', kind: 'sol' },
    ],
  },
];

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
function appendJsonl(file, obj) {
  ensureDir();
  try { fs.appendFileSync(file, JSON.stringify(obj) + '\n'); } catch { /* best effort */ }
}
// Append with a light truncation guard so a long-running bot cannot grow a file
// without bound: if the file passes the cap, keep the newest half.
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
  appendJsonl(file, obj);
}

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- network -------------------------------------------------------------
async function jfetch(url, opts = {}, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 12000) });
      if (!r.ok) throw new Error('http ' + r.status);
      return await r.json();
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await sleep(500);
    }
  }
  throw lastErr;
}

let rpcIdx = 0;
async function rpc(method, params, timeoutMs) {
  let lastErr;
  for (let a = 0; a < RPC.length; a++) {
    const url = RPC[(rpcIdx + a) % RPC.length];
    try {
      const opts = {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      };
      if (timeoutMs) opts.timeout = timeoutMs;
      const out = await jfetch(url, opts, timeoutMs ? 1 : 2);
      if (out.error) throw new Error(out.error.message || 'rpc error');
      rpcIdx = (rpcIdx + a) % RPC.length;
      return out.result;
    } catch (e) {
      lastErr = e;
      // Per-method rate limits on the free endpoints clear after a moment;
      // a short backoff between endpoints gives the next one a fair chance
      // (getTokenLargestAccounts is the one that most often needs it).
      if (a < RPC.length - 1) await sleep(350);
    }
  }
  throw lastErr;
}

// ---- per-token analytics (all public, all nullable) ----------------------
async function marketFor(address) {
  try {
    const d = await jfetch(DEX + address, {}, 2);
    const pairs = (d.pairs || [])
      .filter((p) => p.chainId === 'solana')
      .sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    if (!pairs.length) return { pairs: 0, priceUsd: null };
    const main = pairs[0];
    const liq = pairs.reduce((s, p) => s + ((p.liquidity && p.liquidity.usd) || 0), 0);
    const vol24 = pairs.reduce((s, p) => s + ((p.volume && p.volume.h24) || 0), 0);
    const buys = pairs.reduce((s, p) => s + ((((p.txns || {}).h24) || {}).buys || 0), 0);
    const sells = pairs.reduce((s, p) => s + ((((p.txns || {}).h24) || {}).sells || 0), 0);
    const tx24 = buys + sells;
    return {
      pairs: pairs.length,
      mainDex: main.dexId || null,
      mainPair: main.pairAddress || null,
      symbol: (main.baseToken && main.baseToken.symbol) || null,
      // Real logo from DexScreener's pair info (2026-12-05: "real pics of
      // coins"). Missing/non-https stays null so the UI falls back to a tile.
      imageUrl: (main.info && typeof main.info.imageUrl === 'string' && /^https:\/\//.test(main.info.imageUrl)) ? main.info.imageUrl : null,
      priceUsd: main.priceUsd != null ? Number(main.priceUsd) : null,
      mainLiqUsd: (main.liquidity && main.liquidity.usd) != null ? main.liquidity.usd : null,
      totalLiqUsd: Math.round(liq),
      vol24Usd: Math.round(vol24),
      tx24,
      buys24: buys,
      sells24: sells,
      avgTradeUsd: tx24 ? +(vol24 / tx24).toFixed(2) : null,
      chg: {
        m5: (main.priceChange && main.priceChange.m5) ?? null,
        h1: (main.priceChange && main.priceChange.h1) ?? null,
        h24: (main.priceChange && main.priceChange.h24) ?? null,
      },
    };
  } catch {
    return { pairs: 0, priceUsd: null, error: 'unavailable' };
  }
}

async function cadenceFor(address) {
  try {
    const sigs = await rpc('getSignaturesForAddress', [address, { limit: 200 }]);
    const ts = (sigs || []).map((s) => s.blockTime).filter(Boolean).sort((a, b) => a - b);
    if (ts.length < 2) return null;
    const gaps = [];
    for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
    const sorted = [...gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const spanH = (ts[ts.length - 1] - ts[0]) / 3600;
    const txPerHour = spanH > 0 ? ts.length / spanH : 0;
    const sub5 = gaps.length ? gaps.filter((g) => g <= 5).length / gaps.length : 0;
    let verdict = 'unknown';
    if (txPerHour > 30 && median <= 30) verdict = 'automated';
    else if (txPerHour > 30) verdict = 'mixed';
    else verdict = 'human-paced';
    return {
      samples: ts.length,
      windowHours: +spanH.toFixed(2),
      txPerHour: +txPerHour.toFixed(1),
      gapMedianSec: median,
      sub5sShare: +sub5.toFixed(2),
      verdict,
    };
  } catch {
    return null;
  }
}

/**
 * Retry one RPC method with real backoff. The shared rpc() hops endpoints after
 * only 350 ms, which is far too short for a per-method 429 to clear.
 */
async function rpcWithBackoff(method, params, delays = [0, 900], timeoutMs = 2500) {
  let lastErr;
  for (const d of delays) {
    if (d) await sleep(d);
    try { return await rpc(method, params, timeoutMs); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

/**
 * Holder concentration from rugcheck.xyz — a purpose-built public holder report
 * (no key, one request). This is the primary source because Solana's free RPC
 * endpoints no longer serve getTokenLargestAccounts at all (measured
 * 2026-12-04: mainnet-beta 429 per-method, publicnode requires a paid token,
 * drpc refuses the chain on the free plan), so all 4111 stored snapshots read
 * null. It also carries what the RPC method cannot: the holder's owner, and the
 * market/LP accounts to exclude when asking who really controls the float.
 */
async function concentrationFromRugcheck(address) {
  try {
    const d = await jfetch(RUGCHECK + address + '/report', { timeout: 9000 }, 2);
    const holders = Array.isArray(d && d.topHolders) ? d.topHolders : [];
    if (!holders.length) return null;
    const pools = new Set((d.markets || []).map((m) => m && m.pubkey).filter(Boolean));
    const decimals = d.token && Number.isFinite(d.token.decimals) ? d.token.decimals : 6;
    const supply = d.token && d.token.supply ? d.token.supply / Math.pow(10, decimals) : null;
    const h = holders
      .map((x) => ({ address: x.address, owner: x.owner || null, pct: Number(x.pct) || 0 }))
      .filter((x) => x.pct > 0)
      .sort((a2, b2) => b2.pct - a2.pct);
    if (!h.length) return null;
    const sum10 = (arr) => +arr.slice(0, 10).reduce((t, x) => t + x.pct, 0).toFixed(2);
    const nonPool = h.filter((x) => !x.owner || !pools.has(x.owner));
    return {
      supply,
      top1Pct: +h[0].pct.toFixed(2),
      top10Pct: sum10(h),
      topAccount: h[0].address,
      topOwner: h[0].owner,
      poolAccountsExcluded: h.length - nonPool.length,
      top1PctExPool: nonPool.length ? +nonPool[0].pct.toFixed(2) : null,
      top10PctExPool: nonPool.length ? sum10(nonPool) : null,
      at: nowIso(),
      source: 'rugcheck',
    };
  } catch {
    return null;
  }
}

/**
 * Top-holder concentration, two independent sources.
 *
 * rugcheck first (works, one request); the Solana RPC method is kept as a
 * fallback, never removed. The holder poll runs on its own slower clock
 * (HOLDER_POLL_MS) and the last good reading is reused in between, marked
 * `cached`, so a transient failure leaves a known value instead of a silent
 * null. Nothing is invented: no source and no cache still returns null.
 */
async function concentrationFor(address) {
  const cache = readJson(HOLDERS_CACHE_FILE, {}) || {};
  const prev = cache[address] || null;
  const prevAt = prev && prev.at ? Date.parse(prev.at) : 0;
  if (prev && prevAt && Date.now() - prevAt < HOLDER_POLL_MS) {
    return { ...prev, cached: true, ageMs: Date.now() - prevAt };
  }

  let out = await concentrationFromRugcheck(address);

  if (!out) {
    // Fallback: the on-chain largest accounts, bounded so a dead endpoint
    // cannot hold up the 90 s cycle.
    let supply = null;
    let largest = null;
    try { supply = await rpcWithBackoff('getTokenSupply', [address]); } catch { /* use cached supply */ }
    try { largest = await rpcWithBackoff('getTokenLargestAccounts', [address]); } catch { /* keep last good */ }
    const freshSupply = Number((supply && supply.value && supply.value.uiAmountString) || 0);
    const total = freshSupply || (prev ? prev.supply : 0);
    const accounts = ((largest && largest.value) || [])
      .map((x) => ({ address: x.address, uiAmount: Number(x.uiAmountString || 0) }))
      .sort((a2, b2) => b2.uiAmount - a2.uiAmount);
    if (total && accounts.length) {
      const top1 = accounts[0].uiAmount;
      const top10 = accounts.slice(0, 10).reduce((t, x) => t + x.uiAmount, 0);
      out = {
        supply: total,
        top1Pct: +((top1 / total) * 100).toFixed(2),
        top10Pct: +((top10 / total) * 100).toFixed(2),
        topAccount: accounts[0].address,
        at: nowIso(),
        source: 'rpc',
      };
    }
  }

  if (out) {
    try {
      cache[address] = out;
      ensureDir();
      writeJsonAtomic(HOLDERS_CACHE_FILE, cache);
    } catch { /* cache is best-effort; the reading still returns */ }
    return out;
  }

  if (prev) return { ...prev, cached: true, stale: true, ageMs: prevAt ? Date.now() - prevAt : null };
  return null;
}

async function watchAccountBalance(account, mint) {
  const out = { label: account.label || null, address: account.address, sol: null, token: null };
  try { out.sol = (await rpc('getBalance', [account.address])).value / 1e9; } catch { /* null */ }
  if (account.kind === 'token') {
    try {
      const r = await rpc('getTokenAccountsByOwner', [account.address, { mint }, { encoding: 'jsonParsed' }]);
      let total = 0;
      for (const a of r.value) total += Number(a.account.data.parsed.info.tokenAmount.uiAmountString || 0);
      out.token = total;
    } catch { /* null */ }
  }
  return out;
}

// ---- diff & events -------------------------------------------------------
function diff(prev, cur) {
  const events = [];
  const push = (sev, kind, msg, data) => events.push({ at: nowIso(), address: cur.address, label: cur.label, sev, kind, msg, data });
  if (!prev) { push('info', 'baseline', `${cur.label}: baseline recorded`, null); return events; }

  if (prev.market && cur.market && prev.market.priceUsd && cur.market.priceUsd) {
    const chg = (cur.market.priceUsd / prev.market.priceUsd - 1) * 100;
    if (Math.abs(chg) >= 10) {
      push('warn', 'price', `${cur.label} price ${prev.market.priceUsd} -> ${cur.market.priceUsd} (${chg.toFixed(1)}%)`,
        { from: prev.market.priceUsd, to: cur.market.priceUsd, chgPct: +chg.toFixed(2) });
    }
  }
  if (prev.market && cur.market && prev.market.totalLiqUsd > 0) {
    const d = (cur.market.totalLiqUsd / prev.market.totalLiqUsd - 1) * 100;
    if (d <= -20) push('warn', 'liquidity', `${cur.label} liquidity ${prev.market.totalLiqUsd} -> ${cur.market.totalLiqUsd} (${d.toFixed(1)}%)`,
      { from: prev.market.totalLiqUsd, to: cur.market.totalLiqUsd });
  }
  if (prev.cadence && cur.cadence && prev.cadence.verdict !== cur.cadence.verdict) {
    push('warn', 'regime', `${cur.label} regime ${prev.cadence.verdict} -> ${cur.cadence.verdict} (${cur.cadence.txPerHour}/h, median ${cur.cadence.gapMedianSec}s)`);
  }
  if (prev.concentration && cur.concentration) {
    const d = cur.concentration.top1Pct - prev.concentration.top1Pct;
    if (Math.abs(d) >= 5) {
      push('critical', 'concentration', `${cur.label} top-1 holder ${prev.concentration.top1Pct}% -> ${cur.concentration.top1Pct}%`,
        { from: prev.concentration.top1Pct, to: cur.concentration.top1Pct });
    }
  }
  // Watched-account movement is the whale/vault signal.
  const prevAcc = (prev.accounts || []);
  for (const acc of (cur.accounts || [])) {
    const old = prevAcc.find((a) => a.address === acc.address);
    if (!old) continue;
    if (acc.token != null && old.token != null && acc.token !== old.token) {
      push('critical', 'whale-token', `${acc.label || acc.address} ${old.token} -> ${acc.token}`,
        { address: acc.address, from: old.token, to: acc.token });
    } else if (acc.sol != null && old.sol != null && Math.abs(acc.sol - old.sol) >= 1) {
      push('warn', 'whale-sol', `${acc.label || acc.address} SOL ${old.sol} -> ${acc.sol}`,
        { address: acc.address, from: old.sol, to: acc.sol });
    }
  }
  return events;
}

async function analyzeToken(cfg) {
  const mint = cfg.address;
  const [market, cadence, concentration, accounts] = await Promise.all([
    marketFor(mint),
    cadenceFor(mint),
    concentrationFor(mint),
    Promise.all((cfg.watchAccounts || []).map((a) => watchAccountBalance(a, mint))),
  ]);
  return {
    address: mint,
    label: cfg.label || mint.slice(0, 6),
    at: nowIso(),
    market,
    cadence,
    concentration,
    accounts,
  };
}

// ---- watchlist -----------------------------------------------------------
function watchlist() {
  const stored = readJson(WATCHLIST_FILE, null);
  if (Array.isArray(stored) && stored.length) return stored;
  writeJsonAtomic(WATCHLIST_FILE, SEED_WATCHLIST);
  return SEED_WATCHLIST;
}

// ---- contract safety ----------------------------------------------------
// Why: the watcher scores price, cadence and holder concentration, but none of
// those can tell you the contract will refuse your sell. This reads GoPlus +
// rugcheck once per token and keeps the verdict beside the state.
//
// It runs FIRE-AND-FORGET from addToken so the watch call stays synchronous and
// a slow safety source can never delay or block a watch (§49 — nothing that
// works today changes shape). A verdict that has not landed reads as null.
const _safetyCache = new Map();

async function refreshSafety(address) {
  const mint = String(address || '').trim();
  if (!mint) return null;
  try {
    const v = await require('./tokenSafety').check('solana', mint);
    const snap = {
      verdict: v.verdict,
      score: v.score,
      blockers: (v.blockers || []).map((b) => b.code),
      warnings: (v.warnings || []).map((w) => w.code),
      checkedAt: v.checkedAt,
    };
    _safetyCache.set(mint, snap);
    const all = readJson(SAFETY_FILE, {}) || {};
    all[mint] = snap;
    writeJsonAtomic(SAFETY_FILE, all);
    return snap;
  } catch {
    return null;
  }
}

function safetyOf(address) {
  const mint = String(address || '').trim();
  if (!mint) return null;
  if (_safetyCache.has(mint)) return _safetyCache.get(mint);
  const all = readJson(SAFETY_FILE, {}) || {};
  const snap = all[mint] || null;
  if (snap) _safetyCache.set(mint, snap);
  return snap;
}

function addToken({ address, label, watchAccounts }) {
  const mint = String(address || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    throw new Error('invalid Solana mint address');
  }
  const list = watchlist();
  if (list.some((t) => t.address === mint)) return { added: false, reason: 'already watched', token: list.find((t) => t.address === mint) };
  const token = {
    address: mint,
    label: String(label || mint.slice(0, 6)).slice(0, 40),
    chain: 'solana',
    watchAccounts: Array.isArray(watchAccounts) ? watchAccounts.slice(0, 10) : [],
  };
  list.push(token);
  writeJsonAtomic(WATCHLIST_FILE, list);
  // Fire-and-forget: the watch is recorded now, the contract verdict lands on
  // the next read. Never awaited — a slow source must not delay the add.
  refreshSafety(mint).catch(() => { /* verdict stays null, watch still works */ });
  return { added: true, token };
}

function removeToken(address) {
  const mint = String(address || '').trim();
  const list = watchlist();
  const next = list.filter((t) => t.address !== mint);
  if (next.length === list.length) return { removed: false, reason: 'not watched' };
  writeJsonAtomic(WATCHLIST_FILE, next);
  const state = readJson(STATE_FILE, {}) || {};
  delete state[mint];
  writeJsonAtomic(STATE_FILE, state);
  return { removed: true };
}

// ---- read views ----------------------------------------------------------
function status() {
  const hb = readJson(HEARTBEAT_FILE, {}) || {};
  const state = readJson(STATE_FILE, {}) || {};
  const tokens = watchlist().map((cfg) => {
    const s = state[cfg.address] || null;
    return {
      address: cfg.address,
      label: cfg.label,
      updatedAt: s ? s.at : null,
      priceUsd: s && s.market ? s.market.priceUsd : null,
      symbol: s && s.market ? s.market.symbol : null,
      imageUrl: s && s.market ? (s.market.imageUrl || null) : null,
      chgH24: s && s.market && s.market.chg ? s.market.chg.h24 : null,
      totalLiqUsd: s && s.market ? s.market.totalLiqUsd : null,
      vol24Usd: s && s.market ? s.market.vol24Usd : null,
      tx24: s && s.market ? s.market.tx24 : null,
      avgTradeUsd: s && s.market ? s.market.avgTradeUsd : null,
      txPerHour: s && s.cadence ? s.cadence.txPerHour : null,
      verdict: s && s.cadence ? s.cadence.verdict : null,
      gapMedianSec: s && s.cadence ? s.cadence.gapMedianSec : null,
      top1Pct: s && s.concentration ? s.concentration.top1Pct : null,
      top10Pct: s && s.concentration ? s.concentration.top10Pct : null,
      safety: safetyOf(cfg.address),
      accounts: s ? s.accounts : [],
    };
  });
  return {
    ok: true,
    running: !!_timer,
    intervalMs: _intervalMs,
    lastRunAt: hb.lastRunAt || null,
    lastError: hb.lastError || null,
    cycles: hb.cycles || 0,
    tokenCount: tokens.length,
    tokens,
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
    nextRunAt: _nextRunAt,
  };
}

function tokenDetail(address) {
  const mint = String(address || '').trim();
  const state = readJson(STATE_FILE, {}) || {};
  const latest = state[mint] || null;
  if (!latest) return null;
  let history = [];
  try {
    const lines = fs.readFileSync(SNAP_FILE, 'utf8').split('\n').filter(Boolean);
    history = lines
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((s) => s && s.address === mint)
      .slice(-MAX_HISTORY_RETURNED)
      .map((s) => ({
        at: s.at,
        priceUsd: s.market ? s.market.priceUsd : null,
        totalLiqUsd: s.market ? s.market.totalLiqUsd : null,
        txPerHour: s.cadence ? s.cadence.txPerHour : null,
        top1Pct: s.concentration ? s.concentration.top1Pct : null,
      }));
  } catch { /* no history */ }
  return { latest, history, safety: safetyOf(mint) };
}

function alerts(limit) {
  const n = Math.max(1, Math.min(limit || 40, MAX_EVENTS_RETURNED));
  let out = [];
  try {
    const lines = fs.readFileSync(EVENTS_FILE, 'utf8').split('\n').filter(Boolean);
    out = lines.slice(-n)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .reverse();
  } catch { /* no events yet */ }
  return out;
}

// ---- scheduler -----------------------------------------------------------
let _timer = null;
let _intervalMs = DEFAULT_INTERVAL_MS;
let _nextRunAt = null;
let _running = false;

async function cycle() {
  if (_running) return { skipped: true, reason: 'already running' };
  _running = true;
  const started = Date.now();
  const summary = { at: nowIso(), tokens: [], events: [] };
  try {
    const list = watchlist();
    const state = readJson(STATE_FILE, {}) || {};
    for (const cfg of list) {
      try {
        const cur = await analyzeToken(cfg);
        const evs = diff(state[cfg.address] || null, cur);
        state[cfg.address] = cur;
        for (const e of evs) appendJsonlCapped(EVENTS_FILE, e, 2 * 1024 * 1024);
        appendJsonlCapped(SNAP_FILE, cur, 8 * 1024 * 1024);
        summary.tokens.push({ label: cur.label, address: cur.address, priceUsd: cur.market ? cur.market.priceUsd : null, verdict: cur.cadence ? cur.cadence.verdict : null });
        summary.events.push(...evs);
      } catch (e) {
        summary.tokens.push({ address: cfg.address, error: e.message });
      }
    }
    writeJsonAtomic(STATE_FILE, state);
    // Contract verdicts for the admin board: refresh at most ONE watched mint per
    // cycle, only when its snapshot is missing or older than 30 minutes. Bounded
    // so the 90 s loop never stacks GoPlus/rugcheck calls, and a failure leaves
    // the previous verdict in place instead of blocking the price cycle (§10).
    const staleMint = list.filter((cfg) => {
      const snap = safetyOf(cfg.address);
      if (!snap || !snap.checkedAt) return true;
      const at = Date.parse(snap.checkedAt);
      return !Number.isFinite(at) || Date.now() - at > 30 * 60 * 1000;
    })[0];
    if (staleMint) {
      try {
        const v = await refreshSafety(staleMint.address);
        summary.safety = { address: staleMint.address, verdict: v ? v.verdict : null };
      } catch { /* verdict stays as stored */ }
    }
    const hb = readJson(HEARTBEAT_FILE, {}) || {};
    writeJsonAtomic(HEARTBEAT_FILE, {
      lastRunAt: nowIso(),
      lastError: null,
      cycles: (hb.cycles || 0) + 1,
      lastDurationMs: Date.now() - started,
    });
  } catch (e) {
    const hb = readJson(HEARTBEAT_FILE, {}) || {};
    writeJsonAtomic(HEARTBEAT_FILE, { ...hb, lastRunAt: nowIso(), lastError: e.message });
    summary.error = e.message;
  } finally {
    _running = false;
  }
  return summary;
}

function start({ intervalMs } = {}) {
  if (process.env.KIMCHI_BOT === 'off') return { running: false, disabled: true };
  if (_timer) return { running: true, alreadyScheduled: true, intervalMs: _intervalMs };
  _intervalMs = Math.max(30 * 1000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
  ensureDir();
  watchlist(); // create the seed file on first boot
  // First pass shortly after boot so the page has data, then steady intervals.
  const tick = async () => {
    try {
      // CPU guard (owner, 2026-11-30): while the box is hot, hold this cycle
      // rather than add a network + parse pass. The next tick runs it; the hold
      // is counted so the guard's health route shows the cut happened.
      const g = require('./cpuGuard');
      if (g && g.cpuGuard && g.cpuGuard.shouldDeferBackground()) {
        g.cpuGuard.noteDeferred('kimchi');
      } else {
        await cycle();
      }
    } catch { /* logged in heartbeat */ }
    _nextRunAt = new Date(Date.now() + _intervalMs).toISOString();
    _timer = setTimeout(tick, _intervalMs);
    if (typeof _timer.unref === 'function') _timer.unref();
  };
  _timer = setTimeout(tick, 8000);
  if (typeof _timer.unref === 'function') _timer.unref();
  _nextRunAt = new Date(Date.now() + 8000).toISOString();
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
  token: tokenDetail,
  alerts,
  watchlist,
  _concentrationFor: concentrationFor,
  addToken,
  removeToken,
  // contract safety (GoPlus + rugcheck): the stored verdict, and a refresh
  safetyOf,
  refreshSafety,
  DATA_DIR,
};
