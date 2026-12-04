#!/usr/bin/env node
/**
 * winner-watch — the forward-looking half of the winner-path research.
 *
 * `winner-paths.cjs` can only describe winners that already happened. This
 * script builds the record that makes a *future* winner comparable: every run
 * it discovers Solana candidates, keeps a persistent registry of everything it
 * has ever seen (append-only — a token that drops off trending is still being
 * measured), and appends one measured snapshot per token per run.
 *
 * The two features it ranks on are the only ones that replicated across assets
 * in the 2026-12-04 board test (volume vs its 6h median and volume 3h trend:
 * 23 of 27 assets each). The KIMCHI leg-entry signature is carried as a
 * labelled hypothesis (9 observations), never as an established rule.
 *
 *   node scripts/winner-watch.cjs                 # discover + snapshot + brief
 *   node scripts/winner-watch.cjs --no-write      # console only, nothing stored
 *   node scripts/winner-watch.cjs --limit=12      # cap tokens polled this run
 *   node scripts/winner-watch.cjs --loop          # 8 passes, 15 min apart (~2h), then stop
 *   node scripts/winner-watch.cjs --json          # the derived object only
 *
 * Research, not advice. No wallet, no key, no execution path: this script can
 * only read public data and write its own files (CLAUDE.md §10, §13, §16).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'data', 'winner-watch');
const REGISTRY = path.join(DIR, 'tokens.jsonl');
const SNAP = path.join(DIR, 'snapshots.jsonl');
const LOCK = path.join(DIR, '.lock');
const OUT_DIR = path.join(ROOT, 'outputs');

const DEX = 'https://api.dexscreener.com/latest/dex';
const RUG = 'https://api.rugcheck.xyz/v1/tokens/';

const args = new Set(process.argv.slice(2));
const JSON_ONLY = args.has('--json');
const NO_WRITE = args.has('--no-write');
const LIMIT = Number((process.argv.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || 24;

// Loop mode is bounded on purpose: it records a series and then ends, so no
// unattended job keeps polling public APIs after the reason for running it is over.
const LOOP = args.has('--loop');
const CYCLES = Number((process.argv.find((a) => a.startsWith('--cycles=')) || '').split('=')[1]) || 8;
const INTERVAL_MIN = Number((process.argv.find((a) => a.startsWith('--interval=')) || '').split('=')[1]) || 15;

process.stdout.on('error', (err) => { if (err && err.code === 'EPIPE') process.exit(0); });

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

async function jfetch(url, tries = 2, timeout = 9000) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error('http ' + r.status);
      return await r.json();
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await sleep(600);
    }
  }
  throw lastErr;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { const d = JSON.parse(t); if (d && typeof d === 'object') out.push(d); } catch { /* skip a torn line */ }
  }
  return out;
}

function appendJsonl(file, rows) {
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Rotate by size rather than truncate: an archive keeps the history that a
  // winner's path will later be compared against.
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 24 * 1024 * 1024) {
      fs.renameSync(file, path.join(path.dirname(file), `snapshots-${new Date().toISOString().slice(0, 10)}-${Date.now()}.jsonl`));
    }
  } catch { /* fresh file is fine */ }
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

/* ------------------------------------------------------------ lock */
function acquireLock() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    if (fs.existsSync(LOCK)) {
      const info = JSON.parse(fs.readFileSync(LOCK, 'utf8').replace(/\0/g, '') || '{}');
      const age = Date.now() - Date.parse(info.at || 0);
      if (Number.isFinite(age) && age >= 0 && age < 5 * 60 * 1000) return { ok: false, holder: info };
    }
    fs.writeFileSync(LOCK, JSON.stringify({ at: nowIso(), pid: process.pid }));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
function releaseLock() { try { fs.unlinkSync(LOCK); } catch { /* already gone */ } }

/* ----------------------------------------------------- discovery */
const SEEDS = ['SOL pump', 'raydium', 'pumpswap'];
const MAJOR = /^(USDC|USDT|SOL|WSOL|MSOL|JITOSOL|JUPSOL|BSOL|USDS|PYUSD|USDG)$/i;

/** One DexScreener search per seed, Solana only, deduped by base mint. */
async function discover() {
  const byMint = new Map();
  for (const q of SEEDS) {
    let d;
    try { d = await jfetch(`${DEX}/search?q=${encodeURIComponent(q)}`); } catch { continue; }
    for (const p of (d && d.pairs) || []) {
      if (p.chainId !== 'solana') continue;
      const mint = p.baseToken && p.baseToken.address;
      if (!mint || MAJOR.test((p.baseToken.symbol || '').trim())) continue;
      const liq = num(p.liquidity && p.liquidity.usd) || 0;
      const v24 = num(p.volume && p.volume.h24) || 0;
      if (liq < 15000 || v24 < 40000) continue;
      const ageH = p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / 3.6e6 : null;
      if (ageH != null && ageH < 2) continue;              // too new to have a shape
      const prev = byMint.get(mint);
      if (!prev || v24 > prev.v24) byMint.set(mint, { mint, symbol: p.baseToken.symbol, liq, v24, pair: p });
    }
    await sleep(300);
  }
  return [...byMint.values()].sort((a, b) => b.v24 - a.v24);
}

/** Latest pair data for a mint that left the search results. */
async function pairFor(mint) {
  try {
    const d = await jfetch(`${DEX}/tokens/${mint}`, 1, 9000);
    const pairs = ((d && d.pairs) || []).filter((p) => p.chainId === 'solana');
    if (!pairs.length) return null;
    return pairs.sort((a, b) => (num(b.liquidity && b.liquidity.usd) || 0) - (num(a.liquidity && a.liquidity.usd) || 0))[0];
  } catch {
    return null;
  }
}

/* --------------------------------------------------- measurement */
/**
 * Measured state of one token. Every field is read from the provider payload or
 * null — nothing is interpolated.
 */
function measure(pair, holders) {
  const chg = pair.priceChange || {};
  const vol = pair.volume || {};
  const tx = (pair.txns && pair.txns.h24) || {};
  const price = num(pair.priceUsd);
  const h1 = num(vol.h1), h6 = num(vol.h6), h24 = num(vol.h24);
  const buys = num(tx.buys), sells = num(tx.sells);
  const liq = num(pair.liquidity && pair.liquidity.usd);
  const ageH = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 3.6e6 : null;

  // The two features that replicated across assets on 2026-12-04.
  const volExp = (h1 != null && h6 != null && h6 > 0) ? h1 / (h6 / 6) : null;       // last hour vs its own 6h pace
  // A pair younger than 12h has h6 == h24, so "6h pace vs 24h pace" is not a
  // measurement at all — left null rather than reported as a 4x trend.
  const volTrend = (h6 != null && h24 != null && h24 > 0 && (ageH == null || ageH >= 12)) ? (h6 / 6) / (h24 / 24) : null;

  // Carried as a labelled hypothesis (KIMCHI up-legs: 6h -9.5%, 24h -17.2%,
  // range position 6%, buys/sells 0.92, tx burst ~1x) — 9 observations, not a rule.
  const pullback = (num(chg.h6) != null && num(chg.h24) != null) ? num(chg.h6) - num(chg.h24) : null;

  return {
    at: nowIso(),
    mint: pair.baseToken.address,
    symbol: pair.baseToken.symbol,
    name: pair.baseToken.name || null,
    price,
    chg: { m5: num(chg.m5), h1: num(chg.h1), h6: num(chg.h6), h24: num(chg.h24) },
    vol: { h1, h6, h24 },
    liq,
    tx24: { buys, sells },
    buysRatio: (buys != null && sells != null && buys + sells > 0) ? +(buys / (buys + sells)).toFixed(3) : null,
    turnover: (liq && h24) ? +(h24 / liq).toFixed(2) : null,
    volExp: volExp != null ? +volExp.toFixed(2) : null,
    volTrend: volTrend != null ? +volTrend.toFixed(2) : null,
    pullback: pullback != null ? +pullback.toFixed(2) : null,
    pairAgeH: ageH != null ? +ageH.toFixed(1) : null,
    dex: (pair.dexId || null),
    holders: holders ? {
      top1Pct: holders.top1Pct,
      top10Pct: holders.top10Pct,
      top1PctExPool: holders.top1PctExPool,
      top10PctExPool: holders.top10PctExPool,
      poolAccountsExcluded: holders.poolAccountsExcluded,
      source: holders.source,
    } : null,
  };
}

async function holdersFor(mint) {
  try {
    const d = await jfetch(RUG + mint + '/report', 1, 9000);
    const holders = Array.isArray(d && d.topHolders) ? d.topHolders : [];
    if (!holders.length) return null;
    const pools = new Set(((d.markets) || []).map((m) => m && m.pubkey).filter(Boolean));
    const h = holders.map((x) => ({ owner: x.owner || null, pct: Number(x.pct) || 0 })).filter((x) => x.pct > 0).sort((a, b) => b.pct - a.pct);
    const nonPool = h.filter((x) => !x.owner || !pools.has(x.owner));
    const sum10 = (arr) => +arr.slice(0, 10).reduce((t, x) => t + x.pct, 0).toFixed(2);
    return {
      top1Pct: +h[0].pct.toFixed(2),
      top10Pct: sum10(h),
      top1PctExPool: nonPool.length ? +nonPool[0].pct.toFixed(2) : null,
      top10PctExPool: nonPool.length ? sum10(nonPool) : null,
      poolAccountsExcluded: h.length - nonPool.length,
      source: 'rugcheck',
    };
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------- rank */
/** Holder risk, banded on the ex-pool figure (a pool account holding the float is normal). */
function riskOf(holders) {
  if (!holders || holders.top1PctExPool == null) return 'unknown';
  const p = holders.top1PctExPool;
  if (p >= 50) return 'single wallet controls >50%';
  if (p >= 30) return 'top wallet >30%';
  if (p >= 10) return 'top wallet >10%';
  return 'float spread';
}

/**
 * Watch rank — a relative position inside *this* candidate set, built only from
 * features whose evidence is named. It is not a probability and not a signal to
 * buy: the window it comes from is five days of major coins plus nine KIMCHI
 * legs.
 */
function rank(rows) {
  const FEATS = [
    { key: 'volExp', weight: 1.0, evidence: 'broad (23/27 assets, 2026-12-04)' },
    { key: 'volTrend', weight: 1.0, evidence: 'broad (23/27 assets, 2026-12-04)' },
    { key: 'pullback', weight: 0.5, evidence: 'hypothesis (KIMCHI n=9)' },
    { key: 'buysRatio', weight: 0.3, evidence: 'weak (pooled lift +0.16%)' },
    { key: 'turnover', weight: 0.3, evidence: 'unmeasured (carried as context)' },
  ];
  for (const f of FEATS) {
    const vals = rows.map((r) => r[f.key]).filter((v) => v != null);
    f.mean = mean(vals);
    f.sd = vals.length > 1 ? Math.sqrt(mean(vals.map((v) => (v - f.mean) ** 2))) || 1 : 1;
  }
  for (const r of rows) {
    let s = 0, w = 0;
    for (const f of FEATS) {
      const v = r[f.key];
      if (v == null) continue;
      s += f.weight * Math.max(-2.5, Math.min(2.5, (v - f.mean) / f.sd));   // bounded so one outlier cannot own the rank
      w += f.weight;
    }
    r.rankScore = w > 0 ? +(s / w).toFixed(2) : null;
    r.risk = riskOf(r.holders);
  }
  rows.sort((a, b) => (b.rankScore ?? -9) - (a.rankScore ?? -9));
  return { features: FEATS, rows };
}

/* ---------------------------------------------------------- brief */
function buildBrief(state) {
  const { at, discovered, registrySize, measured, features, stale } = state;
  const L = [];
  L.push(`# Winner watch — ${String(at).slice(0, 16).replace('T', ' ')}Z`);
  L.push('');
  L.push('Forward-looking record for winner-path research: what the candidate set looked like');
  L.push('*before* anything ran. Measured only (DexScreener + rugcheck); no forecast, no advice,');
  L.push('no wallet and no execution path.');
  L.push('');
  L.push(`- Registry: **${registrySize}** tokens ever seen (append-only — a token that leaves trending is still measured)`);
  L.push(`- This run: **${discovered}** discovered, **${measured.length}** measured`);
  if (stale.length) L.push(`- Not measured this run: ${stale.join(', ')} (no live pair data returned)`);
  L.push('');
  L.push('## Rank basis (named, not blended)');
  L.push('');
  L.push('| feature | weight | evidence |');
  L.push('|---|---:|---|');
  for (const f of features) L.push(`| ${f.key} | ${f.weight} | ${f.evidence} |`);
  L.push('');
  L.push('A rank is a position inside this candidate set. It is not a probability and it is not a');
  L.push('recommendation: the broad features come from five days of large-cap majors, the pullback');
  L.push('term from nine KIMCHI legs. Both are far too small to call a rule.');
  L.push('');
  L.push('## Candidates');
  L.push('');
  L.push('| # | symbol | price | 1h | 6h | 24h | vol× (1h vs 6h pace) | vol trend (6h vs 24h) | turnover | buys | top-1 (ex-pool) | risk | rank |');
  L.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|');
  measured.forEach((r, i) => {
    const pct = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2) + '%');
    const n = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
    L.push(`| ${i + 1} | ${r.symbol || r.mint.slice(0, 6)} | ${r.price != null ? '$' + r.price : '—'} | ${pct(r.chg.h1)} | ${pct(r.chg.h6)} | ${pct(r.chg.h24)} | ${r.volExp != null ? r.volExp + '×' : '—'} | ${n(r.volTrend)} | ${n(r.turnover)} | ${r.buysRatio != null ? r.buysRatio.toFixed(2) : '—'} | ${r.holders && r.holders.top1PctExPool != null ? r.holders.top1PctExPool + '%' : '—'} | ${r.risk} | ${r.rankScore != null ? r.rankScore.toFixed(2) : '—'} |`);
  });
  L.push('');
  L.push('## How this becomes a winner path');
  L.push('');
  L.push('Every run appends one row per token to `data/winner-watch/snapshots.jsonl`. When a token');
  L.push('later runs, the rows before the run are its measured source state — the same comparison');
  L.push('`scripts/winner-paths.cjs` makes for KIMCHI, but recorded *before* the move instead of after.');
  L.push('A path can only be compared if it was captured; that is the whole point of running this.');
  L.push('');
  L.push('---');
  L.push(`Generated by \`scripts/winner-watch.cjs\` on ${at}. Read-only over public data.`);
  return L.join('\n');
}

/* ----------------------------------------------------------- main */
async function onePass() {
  const lock = NO_WRITE ? { ok: true } : acquireLock();
  if (!lock.ok) {
    console.error(`winner-watch: another run is active (started ${lock.holder && lock.holder.at}) — nothing done`);
    return false;
  }

  try {
    const discovered = await discover();
    const registry = readJsonl(REGISTRY);
    const known = new Map(registry.map((r) => [r.mint, r]));

    // New discoveries are appended to the registry; known tokens keep their
    // first-seen stamp. Nothing is ever removed.
    const newRows = [];
    for (const d of discovered) {
      if (known.has(d.mint)) continue;
      const row = { mint: d.mint, symbol: d.symbol, firstSeenAt: nowIso(), firstSeen: { liq: d.liq, vol24: d.v24 } };
      known.set(d.mint, row);
      newRows.push(row);
    }
    if (!NO_WRITE && newRows.length) appendJsonl(REGISTRY, newRows);

    // Poll order: freshly discovered first (their path is what we most need to
    // record), then the registry's most recent first sighting.
    const order = [
      ...discovered.map((d) => ({ mint: d.mint, pair: d.pair })),
      ...registry.filter((r) => !discovered.some((d) => d.mint === r.mint)).map((r) => ({ mint: r.mint, pair: null })),
    ].slice(0, LIMIT);

    const measured = [];
    const stale = [];
    for (const item of order) {
      let pair = item.pair;
      if (!pair) { pair = await pairFor(item.mint); await sleep(200); }
      if (!pair) { stale.push((known.get(item.mint) || {}).symbol || item.mint.slice(0, 6)); continue; }
      measured.push(measure(pair, null));
      await sleep(120);
    }

    const ranked = rank(measured);

    // Holder risk is context, not a ranking feature, so it is fetched after the
    // order is known — for the candidates that order actually points at.
    for (const r of ranked.rows.slice(0, 15)) {
      r.holders = await holdersFor(r.mint);
      r.risk = riskOf(r.holders);
      await sleep(180);
    }
    const at = nowIso();
    const state = {
      at,
      discovered: discovered.length,
      registrySize: known.size,
      measured: ranked.rows,
      features: ranked.features,
      stale,
    };

    if (!NO_WRITE) {
      appendJsonl(SNAP, ranked.rows.map((r) => ({
        ...r,
        rankScore: r.rankScore,
        risk: r.risk,
      })));
      fs.mkdirSync(OUT_DIR, { recursive: true });
      fs.writeFileSync(path.join(OUT_DIR, `winner-watch-${at.slice(0, 10)}.md`), buildBrief(state) + '\n');
    }

    if (JSON_ONLY) {
      process.stdout.write(JSON.stringify({ ...state, features: ranked.features }, null, 2) + '\n');
      return;
    }

    console.log(`\nWinner watch — ${at.slice(0, 16)}Z`);
    console.log(`Registry ${known.size} tokens (${newRows.length} new) · measured ${measured.length}${stale.length ? ` · no data ${stale.length}` : ''}`);
    console.log('\nRank basis: volExp + volTrend (broad, 23/27 assets) · pullback (KIMCHI n=9) · buys, turnover (weak/unmeasured)\n');
    const pct = (v) => (v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%');
    for (const r of ranked.rows.slice(0, 12)) {
      console.log(`  ${String(r.symbol || '').padEnd(10)} ${(r.price != null ? '$' + r.price : '—').padStart(11)}  1h ${pct(r.chg.h1).padStart(7)}  24h ${pct(r.chg.h24).padStart(8)}  vol× ${r.volExp != null ? r.volExp.toFixed(2) : '—'}  top1 ${(r.holders && r.holders.top1PctExPool != null ? r.holders.top1PctExPool + '%' : '—').padStart(6)}  rank ${r.rankScore != null ? r.rankScore.toFixed(2) : '—'}  ${r.risk}`);
    }
    if (!NO_WRITE) console.log(`\nBrief: outputs/winner-watch-${at.slice(0, 10)}.md`);
    console.log('Research only — no wallet, no key, no execution path.');
  } finally {
    if (!NO_WRITE) releaseLock();
  }
}

async function main() {
  if (!LOOP) { await onePass(); return; }
  for (let i = 1; i <= CYCLES; i++) {
    console.log(`\n— pass ${i}/${CYCLES} —`);
    await onePass();
    if (i < CYCLES) {
      const waitMs = INTERVAL_MIN * 60000;
      console.log(`next pass in ${INTERVAL_MIN} min (${new Date(Date.now() + waitMs).toISOString().slice(0, 16)}Z)`);
      await sleep(waitMs);
    }
  }
  console.log(`\n${CYCLES} pass(es) recorded — loop finished.`);
}

main().catch((e) => {
  try { releaseLock(); } catch { /* nothing to release */ }
  console.error('winner-watch failed:', e && e.message);
  process.exit(1);
});
