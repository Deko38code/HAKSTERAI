#!/usr/bin/env node
'use strict';
/**
 * puzzleWatch.js — the "found BTC" sentinel for the Bitcoin puzzle addresses.
 *
 * WHAT IT WATCHES, AND WHY THAT IS THE ONLY REAL EVENT.
 * ----------------------------------------------------
 * A funded puzzle address can only become crackable in one way: the address
 * SPENDS, which publishes its public key on-chain. Once a public key is known,
 * Pollard's kangaroo solves Q = k*G in ~2*sqrt(W) ops instead of brute-forcing
 * the full 2^(n-1) keyspace. Until an address spends, only hash160(pubkey) is
 * on-chain and no attack is available — that is why #71 (7.10 BTC, never spent)
 * is 2^70 brute force and not 2^35 kangaroo.
 *
 * So the event worth a phone alert is exactly:
 *   - a funded, never-spent address flips to spent  -> pubkey now known
 *   - and, for the loud one, its range is small enough to be cheap
 *
 * Each cycle re-reads every funded puzzle address from mempool.space, diffs it
 * against the last state, and alerts ONLY on a transition (never on every poll).
 *
 * HONESTY (§10, §13, §50.1)
 * -------------------------
 * Balance and spent sums are read live and stored verbatim. The kangaroo cost is
 * exact arithmetic (2^((n-1)/2 + 1) group ops) at a STATED rate; the "cheap" line
 * is a stated ops threshold, never a fabricated wall-clock. Nothing is estimated.
 *
 * SAFETY (§2, §37, §45)
 * ---------------------
 * Read-only network polls and its own data files. It never restarts, kills or
 * reconfigures anything. A failing poll records an error and leaves the last
 * known state in place.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data', 'btc-harvest');
const ITEMS = path.join(DATA_DIR, 'items.jsonl');
const EXPOSURE = path.join(DATA_DIR, 'puzzle-exposure.json');
const STATE = path.join(DATA_DIR, 'puzzle-watch.json');
const EVENTS = path.join(DATA_DIR, 'puzzle-watch-events.jsonl');

// Expected kangaroo group-ops/s stated by the planner (RTX 3090-class). Used only
// to turn an op-count into a labelled duration; it never changes the alert gate.
const KANG_RATE = 2.24e9;
// "Cheap" = an exposed address whose kangaroo work is at or below this many group
// ops. Default 2^45 (~3.5e13 ops): minutes on a GPU farm, hours on one card.
// PUZZLE_CHEAP_LOG2 overrides it. This is a stated policy line, not a measurement.
const CHEAP_LOG2 = Number(process.env.PUZZLE_CHEAP_LOG2) > 0 ? Number(process.env.PUZZLE_CHEAP_LOG2) : 45;

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 min: ~72 address reads, well under the rate limit
const MAX_EVENTS_BYTES = 2 * 1024 * 1024;

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* exists */ } }
function readJson(file, dflt) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; }
}
function writeJsonAtomic(file, obj) {
  ensureDir();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function appendJsonlCapped(file, obj, cap) {
  try {
    ensureDir();
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', { mode: 0o600 });
    const st = fs.statSync(file);
    if (st.size > cap) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      const keep = lines.slice(-Math.floor(cap / 200));
      fs.writeFileSync(file, keep.join('\n') + '\n', { mode: 0o600 });
    }
  } catch { /* a failed event write must not break the cycle */ }
}

// ── funded set (source of truth = items.jsonl from the harvest sweep) ───────────
function loadFunded() {
  const map = new Map();
  try {
    if (fs.existsSync(ITEMS)) {
      for (const line of fs.readFileSync(ITEMS, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t) continue;
        let r;
        try { r = JSON.parse(t); } catch { continue; }
        if (r.source !== 'puzzle') continue;
        const n = Number(r.puzzle);
        const b = Number(r.balanceBtc);
        if (!Number.isFinite(n) || !(b > 0) || !r.address) continue;
        const prev = map.get(r.address);
        if (!prev || b > prev.btc) map.set(r.address, { puzzle: n, address: r.address, btc: b });
      }
    }
  } catch { /* fall through to exposure cache */ }
  if (!map.size) {
    const cache = readJson(EXPOSURE, null);
    for (const r of (cache && Array.isArray(cache.rows) ? cache.rows : [])) {
      const b = Number(r.btc);
      if (r.address && Number.isFinite(Number(r.puzzle)) && b > 0) {
        map.set(r.address, { puzzle: Number(r.puzzle), address: r.address, btc: b });
      }
    }
  }
  if (!map.size) {
    // Last resort: a versioned seed under server/src (present on every box, since
    // server/data is gitignored and a standby slot mirrors CODE but not data). Without
    // this, a failover box would silently track 0 addresses — a failure that looks
    // like a quiet chain (§50.1). The seed is public puzzle addresses; balances are
    // always read live, so a stale btc here never affects an alert.
    try {
      const seed = require('./puzzle-funding-seed.json');
      for (const r of (Array.isArray(seed) ? seed : [])) {
        const b = Number(r.btc);
        if (r.address && Number.isFinite(Number(r.puzzle)) && b > 0) {
          map.set(r.address, { puzzle: Number(r.puzzle), address: r.address, btc: b });
        }
      }
    } catch { /* no seed committed yet */ }
  }
  return [...map.values()].sort((a, b) => a.puzzle - b.puzzle);
}

// ── live on-chain read ─────────────────────────────────────────────────────────
async function fetchAddress(addr) {
  for (let k = 0; k < 3; k++) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 12000);
      const res = await fetch(`https://mempool.space/api/address/${encodeURIComponent(addr)}`, { signal: ctl.signal });
      clearTimeout(to);
      if (res.status === 429) { await sleep(3000 * (k + 1)); continue; }
      if (!res.ok) throw new Error('http ' + res.status);
      const j = await res.json();
      const c = j.chain_stats || {};
      const fundedSat = Number(c.funded_txo_sum || 0);
      const spentSat = Number(c.spent_txo_sum || 0);
      return { fundedSat, spentSat, txCount: Number(c.tx_count || 0), exposed: spentSat > 0, balanceSat: fundedSat - spentSat };
    } catch (e) {
      if (k === 2) return { error: e.message };
      await sleep(2000);
    }
  }
  return { error: 'unreachable' };
}

// ── exact work model (mirrors scripts/btc-kangaroo.cjs) ────────────────────────
function work(n, exposed) {
  const widthLog2 = n - 1;
  const kangLog2 = widthLog2 / 2 + 1;      // log2(2*sqrt(2^(n-1)))
  const bfLog2 = widthLog2;                 // log2(full keyspace)
  return {
    widthLog2,
    attack: exposed ? 'kangaroo' : 'brute-force',
    opsLog2: exposed ? kangLog2 : bfLog2,
  };
}
function durationFor(log2ops) {
  const sec = Math.pow(2, log2ops) / KANG_RATE;
  const Y = 3.156e7;
  if (sec < 90) return `${sec.toFixed(1)} s @ ${(KANG_RATE / 1e9).toFixed(2)}e9 ops/s`;
  if (sec < 5400) return `${(sec / 60).toFixed(1)} min @ ${(KANG_RATE / 1e9).toFixed(2)}e9 ops/s`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)} h @ ${(KANG_RATE / 1e9).toFixed(2)}e9 ops/s`;
  if (sec < Y * 2) return `${(sec / 86400).toFixed(1)} days @ ${(KANG_RATE / 1e9).toFixed(2)}e9 ops/s`;
  return `${(sec / Y).toExponential(1)} years @ ${(KANG_RATE / 1e9).toFixed(2)}e9 ops/s`;
}

function cheapness(n, exposed) {
  const w = work(n, exposed);
  return {
    attack: w.attack,
    opsLog2: w.opsLog2,
    opsStr: exposed ? `~2^${w.opsLog2.toFixed(2)}` : `2^${w.opsLog2}`,
    cheap: exposed && w.opsLog2 <= CHEAP_LOG2,
    duration: exposed ? durationFor(w.opsLog2) : null,
  };
}

// ── transition classifier (pure, so it can be probed without waiting for a spend) ─
function classify(prev, row, live, firstRun) {
  const c = cheapness(row.puzzle, live.exposed);
  const out = [];
  const btc = (live.balanceSat != null ? live.balanceSat : (live.fundedSat - live.spentSat)) / 1e8;
  if (prev && !prev.lastError) {
    if (prev.exposed === false && live.exposed === true) {
      out.push({
        kind: c.cheap ? 'exposed-cheap' : 'exposed',
        severity: c.cheap ? 'critical' : 'info',
        puzzle: row.puzzle, btc, ops: c.opsStr, duration: c.duration,
        text: c.cheap
          ? `#${row.puzzle} just SPENT — public key exposed, kangaroo ${c.opsStr} (${c.duration}) on ${btc.toFixed(8)} BTC`
          : `#${row.puzzle} just SPENT — public key exposed but still ${c.opsStr} (not cheap)`,
      });
    }
    if (live.fundedSat > (prev.fundedSat || 0) + 1) {
      const addedBtc = (live.fundedSat - (prev.fundedSat || 0)) / 1e8;
      out.push({ kind: 'funding', severity: 'info', puzzle: row.puzzle, btc, addedBtc,
        text: `#${row.puzzle} funded +${addedBtc.toFixed(8)} BTC (now ${btc.toFixed(8)})` });
    }
    if (live.spentSat > (prev.spentSat || 0) + 1) {
      const fully = live.balanceSat <= 0;
      const spentBtc = (live.spentSat - (prev.spentSat || 0)) / 1e8;
      out.push({ kind: fully ? 'drained' : 'spent', severity: fully ? 'critical' : 'warn',
        puzzle: row.puzzle, btc, spentBtc,
        text: fully
          ? `#${row.puzzle} drained to 0 — solved or emptied (${spentBtc.toFixed(8)} BTC out)`
          : `#${row.puzzle} spent ${spentBtc.toFixed(8)} BTC (now ${btc.toFixed(8)})` });
    }
  } else if (firstRun && c.cheap) {
    out.push({ kind: 'baseline-cheap', severity: 'critical', puzzle: row.puzzle, btc,
      ops: c.opsStr, duration: c.duration,
      text: `#${row.puzzle} is CHEAP and exposed at baseline — kangaroo ${c.opsStr} (${c.duration}) on ${btc.toFixed(8)} BTC` });
  }
  return out;
}

// ── one scan pass ──────────────────────────────────────────────────────────────
async function cycle({ send = true } = {}) {
  const funded = loadFunded();
  const prior = readJson(STATE, null) || { addresses: {} };
  const priorAddrs = prior.addresses || {};
  const firstRun = !prior.updatedAt;

  // Poll the current funded set plus any address we already track (so a drained
  // one still reports its spent/drain transition once, then goes quiet).
  const tracked = new Map();
  for (const f of funded) tracked.set(f.address, f);
  for (const [addr, st] of Object.entries(priorAddrs)) {
    if (!tracked.has(addr) && st && Number(st.balanceSat) > 0) {
      tracked.set(addr, { puzzle: st.puzzle, address: addr, btc: st.btc || 0 });
    }
  }
  const list = [...tracked.values()].sort((a, b) => a.puzzle - b.puzzle);

  const nextAddresses = { ...priorAddrs };
  const events = [];
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const row = list[i++];
      const live = await fetchAddress(row.address);
      if (live.error) {
        nextAddresses[row.address] = { ...(priorAddrs[row.address] || {}), ...row, lastError: live.error, checkedAt: nowIso() };
        continue;
      }
      const prev = priorAddrs[row.address] || null;
      const next = {
        puzzle: row.puzzle,
        address: row.address,
        btc: live.balanceSat / 1e8,
        fundedSat: live.fundedSat,
        spentSat: live.spentSat,
        txCount: live.txCount,
        exposed: live.exposed,
        balanceSat: live.balanceSat,
        checkedAt: nowIso(),
      };

      for (const e of classify(prev, row, live, firstRun)) {
        events.push({ at: nowIso(), address: row.address, ...e });
      }
      nextAddresses[row.address] = next;
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));

  // prune entries that are inactive (balance 0) and were already reported, so the
  // state file doesn't grow without bound; keep them one cycle then drop.
  const addresses = {};
  for (const [addr, st] of Object.entries(nextAddresses)) {
    if (st && Number(st.balanceSat) > 0) addresses[addr] = st;
    else if (st && !st.reportedEmpty && st.lastError) addresses[addr] = st; // keep unreachable
  }

  const exposedNow = Object.values(addresses).filter((s) => s.exposed === true);
  const cheapNow = exposedNow.filter((s) => cheapness(s.puzzle, true).cheap);
  const state = {
    updatedAt: nowIso(),
    cheapLog2: CHEAP_LOG2,
    tracked: Object.keys(addresses).length,
    exposed: exposedNow.length,
    cheap: cheapNow.length,
    addresses,
  };
  writeJsonAtomic(STATE, state);

  for (const e of events) appendJsonlCapped(EVENTS, e, MAX_EVENTS_BYTES);

  // Delivery: only a real transition is spoken, and a cheap exposure is the one
  // that also mirrors to the owner's phone (§38.5-style signal, read-only).
  if (send && events.length) {
    let telegramBots = null;
    try { telegramBots = require('./telegramBots'); } catch { telegramBots = null; }
    for (const e of events) {
      const head = e.severity === 'critical' ? '🚨 PUZZLE WATCH — crackable'
        : e.severity === 'warn' ? '⚠ PUZZLE WATCH'
          : '🔎 PUZZLE WATCH';
      const msg = `${head}\n\n${e.text}\n\n${e.address}\n\nhttps://mempool.space/address/${e.address}`;
      try {
        if (telegramBots && telegramBots.sendPuzzleAlert) await telegramBots.sendPuzzleAlert(msg);
        else if (telegramBots && telegramBots.sendTradeSignal) await telegramBots.sendTradeSignal(msg);
      } catch { /* delivery optional; the event is already on disk */ }
    }
  }

  const hb = readJson(path.join(DATA_DIR, 'puzzle-watch-health.json'), {}) || {};
  writeJsonAtomic(path.join(DATA_DIR, 'puzzle-watch-health.json'), {
    lastRunAt: nowIso(),
    lastError: null,
    cycles: (hb.cycles || 0) + 1,
    lastEvents: events.length,
    tracked: Object.keys(addresses).length,
    exposed: exposedNow.length,
    cheap: cheapNow.length,
  });

  return { at: nowIso(), tracked: list.length, events, exposed: exposedNow.length, cheap: cheapNow.length, firstRun };
}

// ── read helpers ───────────────────────────────────────────────────────────────
function status() {
  const st = readJson(STATE, null);
  if (!st) return { updatedAt: null, tracked: 0, exposed: 0, cheap: 0, addresses: {} };
  const rows = Object.values(st.addresses || {}).map((s) => {
    const c = cheapness(s.puzzle, s.exposed === true);
    return {
      puzzle: s.puzzle, address: s.address, btc: s.btc,
      exposed: s.exposed === true, cheap: c.cheap, attack: c.attack, ops: c.opsStr,
      duration: c.duration, checkedAt: s.checkedAt, lastError: s.lastError || null,
    };
  }).sort((a, b) => a.puzzle - b.puzzle);
  return { updatedAt: st.updatedAt, cheapLog2: st.cheapLog2, tracked: st.tracked, exposed: st.exposed, cheap: st.cheap, addresses: rows };
}
function health() {
  const hb = readJson(path.join(DATA_DIR, 'puzzle-watch-health.json'), null);
  const st = readJson(STATE, null);
  return {
    ok: !!hb && !hb.lastError,
    lastRunAt: hb ? hb.lastRunAt : null,
    lastError: hb ? hb.lastError : 'never run',
    cycles: hb ? hb.cycles : 0,
    lastEvents: hb ? hb.lastEvents : 0,
    nextRunAt: _nextRunAt,
    tracked: st ? st.tracked : 0,
    exposed: st ? st.exposed : 0,
    cheap: st ? st.cheap : 0,
    cheapLog2: CHEAP_LOG2,
    intervalMs: _intervalMs,
  };
}
function events(limit = 40) {
  try {
    const lines = fs.readFileSync(EVENTS, 'utf8').split('\n').filter(Boolean);
    return lines.slice(-Math.max(1, limit)).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch { return []; }
}

// ── scheduler (recursive setTimeout, exactly like kimchiBot/coinBots) ──────────
let _timer = null;
let _intervalMs = DEFAULT_INTERVAL_MS;
let _nextRunAt = null;
let _running = false;

function start({ intervalMs } = {}) {
  if (process.env.PUZZLE_WATCH === 'off') return { running: false, disabled: true };
  if (_timer) return { running: true, alreadyScheduled: true, intervalMs: _intervalMs };
  _intervalMs = Math.max(60 * 1000, Number(intervalMs) || DEFAULT_INTERVAL_MS);
  ensureDir();
  const tick = async () => {
    if (!_running) {
      _running = true;
      try { await cycle({ send: true }); } catch { /* recorded in health */ }
      _running = false;
    }
    _nextRunAt = new Date(Date.now() + _intervalMs).toISOString();
    _timer = setTimeout(tick, _intervalMs);
    if (typeof _timer.unref === 'function') _timer.unref();
  };
  _timer = setTimeout(tick, 15000); // first pass shortly after boot
  if (typeof _timer.unref === 'function') _timer.unref();
  _nextRunAt = new Date(Date.now() + 15000).toISOString();
  return { running: true, intervalMs: _intervalMs };
}
function stopScheduler() { if (_timer) { clearTimeout(_timer); _timer = null; } return { running: false }; }

module.exports = {
  start, stopScheduler, cycle, status, health, events,
  _cheapness: cheapness, _work: work, _classify: classify, _loadFunded: loadFunded, DATA_DIR, CHEAP_LOG2,
};

// Allow `node server/src/puzzleWatch.js --once` for a manual pass.
if (require.main === module) {
  const argv = process.argv.slice(2);
  const send = argv.includes('--send');
  cycle({ send }).then((r) => {
    if (argv.includes('--json')) { console.log(JSON.stringify(r, null, 2)); return; }
    console.log(`puzzle-watch: tracked ${r.tracked} · exposed ${r.exposed} · cheap ${r.cheap} · events ${r.events.length}`);
    for (const e of r.events) console.log(`  [${e.severity}] ${e.text}`);
    if (!send && r.events.length) console.log('  (events written to disk; rerun with --send to deliver)');
  }).catch((e) => { console.error('puzzle-watch failed:', e.message); process.exit(1); });
}
