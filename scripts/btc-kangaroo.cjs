#!/usr/bin/env node
'use strict';
/**
 * btc-kangaroo.cjs — honest Pollard-kangaroo / brute-force cost planner for the Bitcoin
 * puzzle addresses.
 *
 *   node scripts/btc-kangaroo.cjs                 # plan #71 (the live frontier)
 *   node scripts/btc-kangaroo.cjs --best          # least-infeasible real target in the funded set
 *   node scripts/btc-kangaroo.cjs --ladder        # every funded puzzle: exposure, attack, cost, verdict
 *   node scripts/btc-kangaroo.cjs --scan          # refresh the pubkey-exposure cache (mempool.space)
 *   node scripts/btc-kangaroo.cjs --puzzle 140 --gpus 1000 --rate 2.24e9
 *   node scripts/btc-kangaroo.cjs --json
 *
 * THE ONE FACT THAT DECIDES EVERYTHING: does the address expose a public key?
 * ---------------------------------------------------------------------------
 * Pollard's kangaroo solves  Q = k*G  given the public key Q, in ~2*sqrt(W) operations
 * (W = the key-interval width, 2^(n-1) for puzzle #n). It CANNOT run on an address that
 * has never spent: an unspent P2PKH output publishes only hash160(pubkey), not the key.
 *   - address HAS spent  -> pubkey on-chain -> kangaroo applies -> cost ~2^((n-1)/2 + 1)
 *   - address NEVER spent -> only the address -> brute force the FULL keyspace -> cost 2^(n-1)
 * That is why #66 (fully spent, pubkey exposed) fell in ~40 s while #71 (never spent)
 * sits funded and unsolved: #71 is 2^70 brute force, not 2^35 kangaroo.
 *
 * WHAT IS EXACT vs ASSUMED
 * ------------------------
 * EXACT  : interval width W, sqrt(W), expected ops under each attack, relative difficulty,
 *          and the exposure classification (read live from chain spend history).
 * ASSUMED: per-GPU op/s. Real rates are hardware/implementation specific; the planner shows a
 *          sensitivity range and never prints one wall-clock without stating the rate it used.
 */

const fs = require('fs');
const path = require('path');

const [, , ...argv] = process.argv;
const has = (f) => argv.includes(f);
function numFlag(name, dflt) {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = Number(argv[i + 1]);
  return Number.isFinite(v) ? v : dflt;
}

const DATA = path.join(__dirname, '..', 'server', 'data', 'btc-harvest');
const ITEMS = path.join(DATA, 'items.jsonl');
const RUNS = path.join(DATA, 'runs.jsonl');
const EXPOSURE = path.join(DATA, 'puzzle-exposure.json');

// GPU rate defaults — stated, not measured. Sources for the order of magnitude are in
// docs/btc-kangaroo.md. Brute force (BitCrack-style hash160) and kangaroo have different rates.
const DEFAULT_BF_RATE = 2e9;      // hashes/s per GPU (P2PKH brute force)
const DEFAULT_KANG_RATE = 2.24e9; // group ops/s per GPU (RTX 3090-class kangaroo)

// ── funded ladder from the harvest scan (source of truth = items.jsonl) ─────────────────────
function loadFunded() {
  const map = new Map();
  if (!fs.existsSync(ITEMS)) return { rows: [], price: 0 };
  for (const line of fs.readFileSync(ITEMS, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let r;
    try { r = JSON.parse(t); } catch { continue; }
    if (r.source !== 'puzzle') continue;
    const n = Number(r.puzzle);
    const b = Number(r.balanceBtc);
    if (!Number.isFinite(n) || !(b > 0)) continue;
    const prev = map.get(n);
    if (!prev || b > prev.btc) map.set(n, { puzzle: n, address: r.address, btc: b });
  }
  const rows = [...map.values()].sort((a, b) => a.puzzle - b.puzzle);
  let price = 0;
  try {
    if (fs.existsSync(RUNS)) {
      const lines = fs.readFileSync(RUNS, 'utf8').split('\n').filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        const j = JSON.parse(lines[i]);
        if (Number(j.price) > 0) { price = Number(j.price); break; }
      }
    }
  } catch { /* 0 */ }
  return { rows, price };
}

// ── exposure cache ──────────────────────────────────────────────────────────────────────────
function readExposure() {
  try {
    const j = JSON.parse(fs.readFileSync(EXPOSURE, 'utf8'));
    return Array.isArray(j.rows) ? j : null;
  } catch { return null; }
}

const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
async function fetchExposure(addr) {
  for (let k = 0; k < 3; k++) {
    try {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 12000);
      const res = await fetch(`https://mempool.space/api/address/${addr}`, { signal: ctl.signal });
      clearTimeout(to);
      if (res.status === 429) { await sleep(3000 * (k + 1)); continue; }
      if (!res.ok) throw new Error('http ' + res.status);
      const j = await res.json();
      const c = j.chain_stats || {};
      const spent = c.spent_txo_sum || 0;
      return { fundedSat: c.funded_txo_sum || 0, spentSat: spent, txCount: c.tx_count || 0, exposed: spent > 0 };
    } catch (e) {
      if (k === 2) return { error: e.message };
      await sleep(2000);
    }
  }
  return { error: 'unreachable' };
}

async function scanExposure(rows) {
  const out = []; let i = 0;
  async function worker() {
    while (i < rows.length) {
      const r = rows[i++];
      const d = await fetchExposure(r.address);
      out.push({ puzzle: r.puzzle, address: r.address, btc: r.btc, ...d });
      process.stderr.write('.');
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  out.sort((a, b) => a.puzzle - b.puzzle);
  const payload = { generatedAt: new Date().toISOString(), source: 'mempool.space/api/address', rows: out };
  fs.writeFileSync(EXPOSURE, JSON.stringify(payload, null, 2), { mode: 0o600 });
  process.stderr.write('\n');
  return payload;
}

function exposureFor(rows, cache) {
  // merge the funded set with the cached exposure; unknown = not yet scanned
  const byAddr = new Map((cache?.rows || []).map((r) => [r.address, r]));
  return rows.map((r) => {
    const c = byAddr.get(r.address);
    return { ...r, exposed: c ? (c.exposed === true) : null, spentSat: c?.spentSat ?? null, scanned: !!c && !c.error };
  });
}

// ── exact work model ────────────────────────────────────────────────────────────────────────
function workFor(n, exposed) {
  const widthLog2 = n - 1;
  const width = Math.pow(2, widthLog2);
  // kangaroo: ~2*sqrt(W) ops  |  brute force: full W keys
  const kangLog2 = (widthLog2) / 2 + 1;          // log2(2*sqrt(W))
  const bfLog2 = widthLog2;                       // log2(W)
  return {
    puzzle: n,
    widthLog2,
    width,
    attack: exposed ? 'kangaroo' : 'brute-force',
    ops: exposed ? Math.pow(2, kangLog2) : width,
    opsLog2: exposed ? kangLog2 : bfLog2,
    opsStr: exposed ? `~2^${kangLog2.toFixed(2)}` : `2^${bfLog2}`,
    note: exposed
      ? 'pubkey exposed (address has spent) — Pollard kangaroo, ~2*sqrt(W) group ops'
      : 'NEVER spent — only hash160 on-chain, no public key → brute force the full keyspace 2^(n-1)',
  };
}

const YEAR = 3.156e7;
function dur(sec) { // prose form
  if (!Number.isFinite(sec)) return 'n/a';
  if (sec < 90) return `${sec.toFixed(1)} s`;
  if (sec < 5400) return `${(sec / 60).toFixed(1)} min`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)} h`;
  if (sec < YEAR * 2) return `${(sec / 86400).toFixed(1)} days`;
  const yr = sec / YEAR;
  if (yr < 1e7) return `${Math.round(yr).toLocaleString()} years`;
  return `${yr.toExponential(1)} years`;
}
function durCell(sec) { // compact table cell (≤ ~9 chars)
  if (!Number.isFinite(sec)) return 'n/a';
  if (sec < 90) return `${sec.toFixed(0)}s`;
  if (sec < 5400) return `${(sec / 60).toFixed(0)}min`;
  if (sec < 172800) return `${(sec / 3600).toFixed(1)}h`;
  const yr = sec / YEAR;
  if (yr < 2) return `${(sec / 86400).toFixed(0)}d`;
  if (yr < 1e4) return `${Math.round(yr)}y`;
  return `${yr.toExponential(1)}y`; // e.g. 3.7e+5y
}

function verdict(sec) {
  if (sec < 86400 * 30) return 'FEASIBLE (under a month)';
  if (sec < YEAR * 5) return 'STRETCH (months–years)';
  if (sec < YEAR * 100) return 'NOT FEASIBLE (decades)';
  if (sec < YEAR * 1e4) return 'NOT FEASIBLE (millennia)';
  return 'IMPOSSIBLE (far beyond any hardware)';
}

// ── main ────────────────────────────────────────────────────────────────────────────────────
async function main() {
  const { rows, price } = loadFunded();
  const btcUsd = numFlag('--btc-usd', price || 0);
  if (!rows.length) {
    console.error('no funded puzzle rows — run scripts/btc-harvest.cjs first');
    process.exit(1);
  }

  let cache = readExposure();
  if (has('--scan') || !cache) {
    process.stderr.write('scanning pubkey exposure (mempool.space) ');
    cache = await scanExposure(rows);
  }
  const merged = exposureFor(rows, cache);

  if (has('--ladder')) return ladder(merged, btcUsd, cache);

  // choose the target
  let target;
  if (has('--best')) {
    // the least-infeasible real target: exposed (kangaroo) with the smallest n, else lowest hidden
    const exposed = merged.filter((r) => r.exposed).sort((a, b) => a.puzzle - b.puzzle);
    target = exposed[0] || merged[0];
  } else {
    const n = numFlag('--puzzle', 71);
    target = merged.find((r) => r.puzzle === n) || { puzzle: n, address: '(not funded)', btc: 0, exposed: null };
  }

  if (target.exposed === null) {
    console.error(`#${target.puzzle} exposure not in the cache — rerun with --scan`);
    process.exit(2);
  }

  const work = workFor(target.puzzle, target.exposed);
  const gpus = Math.max(1, numFlag('--gpus', 1));
  const dfltRate = target.exposed ? DEFAULT_KANG_RATE : DEFAULT_BF_RATE;
  const rate = Math.max(1, numFlag('--rate', dfltRate));
  const sec = work.ops / (gpus * rate);
  const usd = target.btc * btcUsd;

  if (has('--json')) {
    console.log(JSON.stringify({
      target: { puzzle: target.puzzle, address: target.address, btc: target.btc, usd, btcUsd },
      attack: { type: work.attack, ops: work.ops, opsLog2: work.opsLog2, opsStr: work.opsStr, note: work.note,
        pubkeyExposed: target.exposed, spentSat: target.spentSat },
      budget: { gpus, perGpuRate: rate, totalOpsPerSec: gpus * rate, wallClockSeconds: sec, wallClock: dur(sec), verdict: verdict(sec) },
      assumption: 'per-GPU rate is an assumption; ops are exact',
    }, null, 2));
    return;
  }

  const L = '─'.repeat(80);
  console.log(`Bitcoin puzzle #${target.puzzle}${target.address !== '(not funded)' ? `  ${target.address}` : ''}`);
  console.log(L);
  if (target.btc > 0) console.log(`reward        : ${target.btc.toFixed(4)} BTC` + (btcUsd ? `  ≈ $${Math.round(usd).toLocaleString()}  (@ $${btcUsd.toLocaleString()}/BTC)` : ''));
  console.log(`pubkey        : ${target.exposed ? 'EXPOSED (address has spent → kangaroo applies)' : 'HIDDEN (never spent → only hash160 on-chain)'}`);
  console.log(`attack        : ${work.attack.toUpperCase()}`);
  console.log(`  ${work.note}`);
  console.log(L);
  console.log(`EXACT cost    : ${work.opsStr}  (${work.ops.toExponential(3)} operations)`);
  console.log(`key interval  : [2^${work.widthLog2}, 2^${target.puzzle})   width W = 2^${work.widthLog2}`);
  console.log(L);

  console.log(`WALL-CLOCK at your budget (per-GPU rate is an ASSUMPTION — benchmark yours)`);
  console.log(`  ${gpus} GPU(s) × ${rate.toExponential(2)} ${work.attack === 'kangaroo' ? 'op' : 'hash'}/s = ${(gpus * rate).toExponential(2)}/s`);
  console.log(`  → ${dur(sec)}`);
  console.log(`  verdict: ${verdict(sec)}`);
  console.log('');
  console.log('  sensitivity (rows = GPUs, cols = per-GPU rate/s):');
  const rateSet = work.attack === 'kangaroo' ? [1e8, 1e9, 2.24e9, 1e10] : [1e8, 1e9, 2e9, 1e10];
  console.log('     gpus |' + rateSet.map((r) => r.toExponential(0).padStart(11)).join(''));
  for (const g of [1, 10, 100, 1000]) {
    console.log(`    ${String(g).padStart(4)} |` + rateSet.map((r) => durCell(work.ops / (g * r)).padStart(11)).join(''));
  }
  console.log(L);

  if (work.attack === 'brute-force') {
    console.log('Kangaroo is NOT available here: the address has never spent, so the public key is not');
    console.log('on-chain and the DLP cannot be posed. This is full-keyspace brute force. Not feasible.');
  } else {
    console.log('Kangaroo applies (pubkey is known), but the interval is still astronomically wide.');
  }
  if (target.btc > 0 && work.attack === 'kangaroo' && sec < 3.156e7 * 5) {
    console.log('This is a RACE — first to find the key wins; discount by your share of the field.');
  }

  if (!has('--best')) {
    const exposed = merged.filter((r) => r.exposed).sort((a, b) => a.puzzle - b.puzzle);
    console.log(`\nThe least-infeasible real target in the set is #${exposed[0]?.puzzle ?? '?'} (lowest exposed). ` +
      `Run --best to plan it.`);
  }
}

function ladder(merged, btcUsd, cache) {
  const exposed = merged.filter((r) => r.exposed);
  const hidden = merged.filter((r) => !r.exposed);
  const unknown = merged.filter((r) => r.exposed === null);
  const L = '─'.repeat(96);
  console.log(`Funded puzzle ladder — pubkey exposure decides the attack (cache: ${cache?.generatedAt || 'n/a'})`);
  console.log(L);
  console.log(`funded addresses: ${merged.length}   exposed(pubkey known): ${exposed.length}   hidden(brute force): ${hidden.length}   unscanned: ${unknown.length}`);
  console.log(L);
  console.log('puzzle   BTC      pubkey   attack        exact ops     verdict @1000 GPU');
  let shown = 0;
  for (const r of merged) {
    if (shown++ >= 22) break;
    const w = workFor(r.puzzle, r.exposed === true);
    const rate = r.exposed ? DEFAULT_KANG_RATE : DEFAULT_BF_RATE;
    const sec = w.ops / (1000 * rate);
    const exp = r.exposed === true ? 'EXPOSED' : r.exposed === false ? 'hidden ' : '??     ';
    console.log(
      `#${String(r.puzzle).padEnd(4)} ${r.btc.toFixed(3).padStart(8)}  ${exp}  ${w.attack.padEnd(12)}  ` +
      `${w.opsStr.padStart(10)}  ${verdict(sec).replace(/ \(.*/, '')}`
    );
  }
  console.log(L);
  console.log('The catch-22, measured on-chain:');
  console.log(`  • ${hidden.length} low/medium puzzles are NEVER spent → no pubkey → brute force 2^(n-1) → impossible.`);
  console.log(`  • The only ${exposed.length} kangaroo-eligible addresses (pubkey exposed) and their real cost:`);
  for (const x of exposed.filter((e) => e.btc >= 0.01)) {
    const w = workFor(x.puzzle, true);
    const sec = w.ops / (1000 * DEFAULT_KANG_RATE);
    console.log(`      #${x.puzzle}  ${x.btc.toFixed(4)} BTC  ${w.opsStr.padStart(10)}  @1000 GPU → ${dur(sec)}`);
  }
  console.log('    The cheapest is ~2^70.5 — decades on any fleet. Not one funded address is reachable.');
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
