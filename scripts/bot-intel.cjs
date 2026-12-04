#!/usr/bin/env node
'use strict';

// bot-intel.cjs — read-only intelligence report over the Kimchi / coin bot data
// and the first-party site analytics. It reads the JSONL snapshots the bots
// already write; it never writes into those files, never calls a network
// endpoint, and never prints a credential or an API key (there are none in this
// data). Output is a markdown dossier plus a short console summary.
//
//   node scripts/bot-intel.cjs              # print summary + write outputs/bot-intel-<date>.md
//   node scripts/bot-intel.cjs --json       # print the derived object as JSON, no file
//   node scripts/bot-intel.cjs --no-write   # print summary only
//
// Data sources (all local, all written by the running bots):
//   server/data/kimchi-bot/{state,heartbeat,market,snapshots.jsonl,events.jsonl}
//   server/data/kimchi-bot/coins/{state,heartbeat,config,snapshots.jsonl,events.jsonl}
//   data/site-analytics.jsonl
//
// Nothing here is a forecast and nothing here is a recommendation. Every number
// is measured from stored data or reported as null (§10, §13).

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const KB = path.join(ROOT, 'server', 'data', 'kimchi-bot');
const COINS = path.join(KB, 'coins');
const ANALYTICS = path.join(ROOT, 'data', 'site-analytics.jsonl');
const OUT_DIR = path.join(ROOT, 'outputs');

const args = new Set(process.argv.slice(2));
const JSON_ONLY = args.has('--json');
const NO_WRITE = args.has('--no-write');

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readJsonl(file) {
  const out = [];
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a torn line */ }
  }
  return out;
}

const num = (v) => (Number.isFinite(v) ? v : (typeof v === 'number' ? v : null));
const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? (a / b - 1) * 100 : null);
const median = (arr) => {
  const a = arr.filter(Number.isFinite).sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : null;
};
const quantile = (arr, p) => {
  const a = arr.filter(Number.isFinite).sort((x, y) => x - y);
  return a.length ? a[Math.floor(p * (a.length - 1))] : null;
};
const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);

// ---------------------------------------------------------------- KIMCHI ---

function analyseKimchi() {
  const state = readJson(path.join(KB, 'state.json'), {}) || {};
  const heartbeat = readJson(path.join(KB, 'heartbeat.json'), {}) || {};
  const snaps = readJsonl(path.join(KB, 'snapshots.jsonl'));
  const events = readJsonl(path.join(KB, 'events.jsonl'));

  const tokenId = Object.keys(state)[0] || null;
  const cur = tokenId ? state[tokenId] : null;

  const rows = snaps.filter((r) => r && r.market && Number.isFinite(r.market.priceUsd));
  const prices = rows.map((r) => r.market.priceUsd);
  const lastAt = rows.length ? Date.parse(rows[rows.length - 1].at) : Date.now();

  const windowStats = (fromH, toH) => {
    const rowsIn = rows.filter((r) => {
      const t = Date.parse(r.at);
      return t > lastAt - fromH * 3600e3 && t <= lastAt - toH * 3600e3;
    });
    return {
      n: rowsIn.length,
      priceMedian: round(median(rowsIn.map((r) => r.market.priceUsd)), 8),
      txPerHourMedian: round(median(rowsIn.map((r) => r.cadence && r.cadence.txPerHour)), 1),
      vol24Median: round(median(rowsIn.map((r) => r.market.vol24Usd)), 0),
      liqMedian: round(median(rowsIn.map((r) => r.market.mainLiqUsd)), 0),
    };
  };

  const byDay = {};
  for (const r of rows) {
    const d = r.at.slice(0, 10);
    (byDay[d] = byDay[d] || []).push(r.market);
  }
  const dailyFlow = Object.keys(byDay).sort().map((d) => {
    const m = byDay[d];
    const med = (f) => median(m.map((o) => o[f]));
    const buys = med('buys24');
    const sells = med('sells24');
    return {
      date: d,
      buys: round(buys, 0),
      sells: round(sells, 0),
      buySellRatio: round(sells ? buys / sells : null, 3),
      liquidityUsd: round(med('mainLiqUsd'), 0),
      vol24Usd: round(med('vol24Usd'), 0),
      avgTradeUsd: round(med('avgTradeUsd'), 2),
      priceMedian: round(med('priceUsd'), 8),
    };
  });

  const verdicts = {};
  for (const r of rows) {
    const v = r.cadence && r.cadence.verdict;
    if (v) verdicts[v] = (verdicts[v] || 0) + 1;
  }
  const txHours = rows.map((r) => r.cadence && r.cadence.txPerHour);
  const sub5 = rows.map((r) => r.cadence && r.cadence.sub5sShare);

  // whale / vault series
  const vault = rows.map((r) => (r.accounts || []).find((a) => a.label === '750M vault')).filter(Boolean);
  const vaultSol = vault.map((a) => a.sol);
  const vaultTok = vault.map((a) => a.token).filter(Number.isFinite);

  const first = rows[0] || null;
  const last = rows[rows.length - 1] || null;
  const dayKeys = Object.keys(byDay).sort();
  const firstDay = dayKeys.length ? dailyFlow[0] : null;
  const lastDay = dailyFlow.length ? dailyFlow[dailyFlow.length - 1] : null;

  // Burst: the current cycle against the trailing distribution.
  const curTx = cur && cur.cadence ? cur.cadence.txPerHour : null;

  return {
    token: tokenId,
    label: cur ? cur.label : null,
    snapshotFrom: first ? first.at : null,
    snapshotTo: last ? last.at : null,
    snapshotCount: rows.length,
    heartbeat,
    current: cur ? {
      at: cur.at,
      priceUsd: cur.market.priceUsd,
      chg: cur.market.chg,
      mainLiqUsd: cur.market.mainLiqUsd,
      totalLiqUsd: cur.market.totalLiqUsd,
      vol24Usd: cur.market.vol24Usd,
      tx24: cur.market.tx24,
      buys24: cur.market.buys24,
      sells24: cur.market.sells24,
      avgTradeUsd: cur.market.avgTradeUsd,
      pairs: cur.market.pairs,
      cadence: cur.cadence,
      concentration: cur.concentration,
      accounts: cur.accounts,
    } : null,
    price: {
      first: prices[0] ?? null,
      last: prices[prices.length - 1] ?? null,
      min: prices.length ? Math.min(...prices) : null,
      max: prices.length ? Math.max(...prices) : null,
      changeSinceStartPct: round(pct(prices[prices.length - 1], prices[0]), 2),
      drawdownFromPeakPct: round(pct(prices[prices.length - 1], Math.max(...prices)), 2),
    },
    windows: {
      last24h: windowStats(24, 0),
      prior24h: windowStats(48, 24),
      twoToFourDays: windowStats(96, 48),
      older: windowStats(1e6, 96),
    },
    dailyFlow,
    cadence: {
      verdicts,
      automatedSharePct: rows.length ? round(((verdicts.automated || 0) / rows.length) * 100, 1) : null,
      txPerHour: { p10: round(quantile(txHours, 0.1), 1), p50: round(quantile(txHours, 0.5), 1), p90: round(quantile(txHours, 0.9), 1), max: round(Math.max(...txHours.filter(Number.isFinite)), 1) },
      sub5sShareMedian: round(median(sub5), 3),
      burstVsMedian: curTx && quantile(txHours, 0.5) ? round(curTx / quantile(txHours, 0.5), 1) : null,
    },
    vault: {
      label: '750M vault',
      addrShort: vault[0] ? String(vault[0].address).slice(0, 8) : null,
      solFirst: vaultSol[0] ?? null,
      solLast: vaultSol[vaultSol.length - 1] ?? null,
      solDelta: vaultSol.length ? round(vaultSol[vaultSol.length - 1] - vaultSol[0], 4) : null,
      tokenFirst: vaultTok[0] ?? null,
      tokenLast: vaultTok[vaultTok.length - 1] ?? null,
      tokenDelta: vaultTok.length ? vaultTok[vaultTok.length - 1] - vaultTok[0] : null,
      tokenUnchanged: vaultTok.length > 1 && vaultTok.every((v) => v === vaultTok[0]),
    },
    windowFlowChange: {
      liquidityPct: firstDay && lastDay ? round(pct(lastDay.liquidityUsd, firstDay.liquidityUsd), 1) : null,
      vol24Pct: firstDay && lastDay ? round(pct(lastDay.vol24Usd, firstDay.vol24Usd), 1) : null,
      tx24Pct: firstDay && lastDay ? round(pct(lastDay.tx24 ?? null, firstDay.tx24 ?? null), 1) : null,
      avgTradePct: firstDay && lastDay ? round(pct(lastDay.avgTradeUsd, firstDay.avgTradeUsd), 1) : null,
      buySellRatioFirst: firstDay ? firstDay.buySellRatio : null,
      buySellRatioLast: lastDay ? lastDay.buySellRatio : null,
    },
    events: {
      count: events.length,
      recent: events.slice(-8),
    },
  };
}

// ------------------------------------------------------------------ COINS ---

function analyseCoins() {
  const state = readJson(path.join(COINS, 'state.json'), {}) || {};
  const heartbeat = readJson(path.join(COINS, 'heartbeat.json'), {}) || {};
  const snaps = readJsonl(path.join(COINS, 'snapshots.jsonl'));
  const events = readJsonl(path.join(COINS, 'events.jsonl'));

  const first = snaps[0] || null;
  const last = snaps[snaps.length - 1] || null;
  const lastMap = new Map(((last && last.coins) || []).map((c) => [c.id, c]));

  const returns = [];
  for (const c of (first && first.coins) || []) {
    const e = lastMap.get(c.id);
    if (!e || !Number.isFinite(c.priceUsd) || !Number.isFinite(e.priceUsd)) continue;
    returns.push({
      id: c.id,
      rankFirst: c.rank,
      rankLast: e.rank,
      priceFirst: c.priceUsd,
      priceLast: e.priceUsd,
      returnPct: round(pct(e.priceUsd, c.priceUsd), 2),
    });
  }
  returns.sort((a, b) => b.returnPct - a.returnPct);

  const maxSwing = {};
  for (const snap of snaps) {
    for (const c of snap.coins || []) {
      if (!Number.isFinite(c.chg24Pct)) continue;
      maxSwing[c.id] = Math.max(maxSwing[c.id] || 0, Math.abs(c.chg24Pct));
    }
  }
  const worstSwing = Object.entries(maxSwing).sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([id, v]) => ({ id, maxAbsChg24Pct: round(v, 1) }));

  const eventByCoin = {};
  const sev = {};
  const kind = {};
  for (const e of events) {
    const key = e.coin || e.id || e.symbol || '?';
    eventByCoin[key] = (eventByCoin[key] || 0) + 1;
    sev[e.sev] = (sev[e.sev] || 0) + 1;
    kind[e.kind] = (kind[e.kind] || 0) + 1;
  }
  const busiest = Object.entries(eventByCoin).sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([id, n]) => ({ id, events: n }));

  const verdicts = {};
  for (const id of Object.keys(state)) {
    const v = state[id].verdict || 'unknown';
    verdicts[v] = (verdicts[v] || 0) + 1;
  }

  return {
    from: first ? first.at : null,
    to: last ? last.at : null,
    snapshotCount: snaps.length,
    coinCount: Object.keys(state).length,
    heartbeat,
    verdicts,
    returns,
    worstSwing,
    events: { count: events.length, severity: sev, kinds: kind, busiestCoins: busiest, recent: events.slice(-6) },
  };
}

// --------------------------------------------------------------- TRAFFIC ---

function analyseTraffic() {
  const events = readJsonl(ANALYTICS);
  const cut = Date.now() - 24 * 3600e3;
  const recent = events.filter((e) => Number.isFinite(e.at) && e.at >= cut);
  const views = recent.filter((e) => e.kind === 'view');
  const beats = recent.filter((e) => e.kind === 'beat');
  const clicks = recent.filter((e) => e.kind === 'click');

  const byPath = {};
  for (const e of views) {
    const o = (byPath[e.path] = byPath[e.path] || { views: 0, hashes: new Set() });
    o.views += 1;
    o.hashes.add(e.ipHash || e.visitor);
  }
  const paths = Object.entries(byPath).sort((a, b) => b[1].views - a[1].views)
    .map(([p, o]) => ({ path: p, views: o.views, distinctHashes: o.hashes.size }));

  const hashes = new Map();
  for (const e of views) hashes.set(e.ipHash || 'unknown', (hashes.get(e.ipHash || 'unknown') || 0) + 1);
  const busiest = [...hashes.entries()].sort((a, b) => b[1] - a[1]);
  const topShare = views.length && busiest.length ? round((busiest[0][1] / views.length) * 100, 0) : null;

  const hourly = {};
  for (const e of views) {
    const h = new Date(e.at).toISOString().slice(0, 13);
    hourly[h] = (hourly[h] || 0) + 1;
  }

  return {
    storedEvents: events.length,
    window: { from: events.length ? new Date(events[0].at).toISOString() : null, to: events.length ? new Date(events[events.length - 1].at).toISOString() : null },
    last24h: {
      views: views.length,
      beats: beats.length,
      clicks: clicks.length,
      distinctIpHashes: hashes.size,
      busiestHashSharePct: topShare,
    },
    paths,
    hourly,
    // A single source producing the bulk of a small window is verification /
    // tunnel traffic, not an audience. Stated as an observation, not a guess
    // about who it was.
    organicSignal: hashes.size <= 3 && views.length > 20 ? 'synthetic-or-single-source' : 'mixed',
  };
}

// ------------------------------------------------------------------ MAIN ---

const report = {
  generatedAt: new Date().toISOString(),
  kimchi: analyseKimchi(),
  coins: analyseCoins(),
  traffic: analyseTraffic(),
};

if (JSON_ONLY) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exit(0);
}

// ------------------------------------------------------------ markdown ----

const L = [];
const push = (...a) => L.push(...a);

function fmt(v, suffix = '') {
  if (v === null || v === undefined) return 'n/a';
  return `${v}${suffix}`;
}

push(`# Bot intel dossier — ${report.generatedAt}`);
push('');
push('_Read-only. Every figure is measured from the bots\' own stored snapshots, or shown as n/a._');
push('_No forecast and no recommendation: this describes what the data says, not what to buy._');
push('');

const K = report.kimchi;
push(`## 1. KIMCHI token (${K.label || 'unknown'})`);
push('');
push(`Snapshots: **${K.snapshotCount}** over ${fmt(K.snapshotFrom)} → ${fmt(K.snapshotTo)} · heartbeat cycles **${K.heartbeat.cycles}** · last error **${K.heartbeat.lastError == null ? 'none' : K.heartbeat.lastError}**.`);
if (K.current) {
  push('');
  push(`Current: **$${K.current.priceUsd}** · 5m ${fmt(K.current.chg.m5, '%')} · 1h ${fmt(K.current.chg.h1, '%')} · 24h ${fmt(K.current.chg.h24, '%')}`);
  push('');
  push(`Liquidity **$${K.current.mainLiqUsd}** (main) / **$${K.current.totalLiqUsd}** (total) · 24h volume **$${K.current.vol24Usd}** · **${K.current.tx24}** trades (**${K.current.buys24}** buys / **${K.current.sells24}** sells) · avg trade **$${K.current.avgTradeUsd}** · **${K.current.pairs}** pairs.`);
}
push('');
push('### Price series');
push('');
push(`- Window change: **${fmt(K.price.changeSinceStartPct, '%')}**`);
push(`- Drawdown from the window's peak: **${fmt(K.price.drawdownFromPeakPct, '%')}** (peak $${K.price.max})`);
push(`- Range: $${K.price.min} – $${K.price.max}`);
push('');
push('### Daily flow (medians across each day)');
push('');
push('| date | buys | sells | buy/sell | liquidity | 24h vol | avg trade | price |');
push('|---|---|---|---|---|---|---|---|');
for (const d of K.dailyFlow) {
  push(`| ${d.date} | ${fmt(d.buys)} | ${fmt(d.sells)} | ${fmt(d.buySellRatio)} | $${fmt(d.liquidityUsd)} | $${fmt(d.vol24Usd)} | $${fmt(d.avgTradeUsd)} | $${fmt(d.priceMedian)} |`);
}
push('');
push('### Window flow change (first day → last day)');
push('');
const F = K.windowFlowChange;
push(`- Liquidity: **${fmt(F.liquidityPct, '%')}**`);
push(`- 24h volume: **${fmt(F.vol24Pct, '%')}**`);
push(`- Average trade size: **${fmt(F.avgTradePct, '%')}**`);
push(`- Buy/sell ratio: **${fmt(F.buySellRatioFirst)} → ${fmt(F.buySellRatioLast)}**`);
push('');
push('### Cadence / who is trading');
push('');
push(`- Verdicts: ${Object.entries(K.cadence.verdicts).map(([k, v]) => `**${k}** ${v}`).join(' · ')} (automated **${fmt(K.cadence.automatedSharePct, '%')}** of snapshots)`);
push(`- tx/hour p10/p50/p90/max: **${fmt(K.cadence.txPerHour.p10)} / ${fmt(K.cadence.txPerHour.p50)} / ${fmt(K.cadence.txPerHour.p90)} / ${fmt(K.cadence.txPerHour.max)}**`);
push(`- Share of inter-trade gaps ≤5 s (median): **${fmt(K.cadence.sub5sShareMedian)}**`);
push(`- Current cycle vs the window median: **${fmt(K.cadence.burstVsMedian, '×')}**`);
push('');
push('### Watched accounts');
push('');
const V = K.vault;
push(`- **${V.label}** (\`${V.addrShort || 'n/a'}…\`) — SOL **${fmt(V.solFirst)} → ${fmt(V.solLast)}** (Δ ${fmt(V.solDelta)}); KIMCHI **${fmt(V.tokenFirst)} → ${fmt(V.tokenLast)}** (Δ ${fmt(V.tokenDelta)})${V.tokenUnchanged ? ' — **unchanged across every snapshot**' : ''}.`);
push('');
push('### Recent KIMCHI events (last 8)');
push('');
for (const e of K.events.recent) push(`- \`${e.at}\` **${e.sev}** ${e.kind}: ${e.msg}`);
push('');

const C = report.coins;
push(`## 2. Top-coin board (${C.coinCount} coins)`);
push('');
push(`Snapshots: **${C.snapshotCount}** over ${fmt(C.from)} → ${fmt(C.to)} · heartbeat cycles **${C.heartbeat.cycles}** · last error **${C.heartbeat.lastError == null ? 'none' : C.heartbeat.lastError}**.`);
push('');
push(`Current verdicts: ${Object.entries(C.verdicts).map(([k, v]) => `**${k}** ${v}`).join(' · ')}`);
push('');
push('### Return over the window');
push('');
push('| coin | return | rank |');
push('|---|---|---|');
for (const r of C.returns) push(`| ${r.id} | ${r.returnPct >= 0 ? '+' : ''}${r.returnPct}% | ${r.rankFirst} → ${r.rankLast} |`);
push('');
push('### Largest 24h swing seen per coin');
push('');
for (const w of C.worstSwing) push(`- ${w.id}: **${w.maxAbsChg24Pct}%**`);
push('');
push('### Alert distribution');
push('');
push(`Total coin events **${C.events.count}** — ${Object.entries(C.events.severity).map(([k, v]) => `${k} ${v}`).join(' · ')}; kinds: ${Object.entries(C.events.kinds).map(([k, v]) => `${k} ${v}`).join(' · ')}.`);
push('');
push(`Busiest coins by event count: ${C.events.busiestCoins.map((b) => `**${b.id}** ${b.events}`).join(' · ')}.`);
push('');
push('Recent coin events:');
push('');
for (const e of C.events.recent) push(`- \`${e.at}\` **${e.sev}** ${e.kind}: ${e.msg}`);
push('');

const T = report.traffic;
push('## 3. Site traffic (first-party, rolling 24h)');
push('');
push(`Stored events: **${T.storedEvents}** (${fmt(T.window.from)} → ${fmt(T.window.to)}).`);
push('');
push(`- Views **${T.last24h.views}** · beats **${T.last24h.beats}** · clicks **${T.last24h.clicks}**`);
push(`- Distinct IP hashes **${T.last24h.distinctIpHashes}** · busiest source produced **${fmt(T.last24h.busiestHashSharePct, '%')}** of views`);
push(`- Signal: **${T.organicSignal}**`);
push('');
if (T.paths.length) {
  push('| path | views | distinct sources |');
  push('|---|---|---|');
  for (const p of T.paths) push(`| ${p.path} | ${p.views} | ${p.distinctHashes} |`);
  push('');
}
push('Hourly views (UTC):');
push('');
push('```');
for (const h of Object.keys(T.hourly).sort()) push(`${h}  ${String(T.hourly[h]).padStart(3)}  ${'█'.repeat(Math.min(T.hourly[h], 60))}`);
push('```');
push('');
push('---');
push('');
push('Generated by `scripts/bot-intel.cjs`. Data read only from `server/data/kimchi-bot/**` and `data/site-analytics.jsonl`.');
push('No credential is present in or printed from this data; no network call is made.');

const md = L.join('\n') + '\n';

let written = null;
if (!NO_WRITE) {
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    written = path.join(OUT_DIR, `bot-intel-${report.generatedAt.slice(0, 10)}.md`);
    fs.writeFileSync(written, md);
  } catch (e) {
    written = null;
  }
}

// console summary
console.log(`KIMCHI $${K.current ? K.current.priceUsd : 'n/a'} · window ${fmt(K.price.changeSinceStartPct, '%')} · drawdown ${fmt(K.price.drawdownFromPeakPct, '%')}`);
console.log(`  flow: buy/sell ${fmt(F.buySellRatioFirst)} -> ${fmt(F.buySellRatioLast)} · liquidity ${fmt(F.liquidityPct, '%')} · vol24 ${fmt(F.vol24Pct, '%')} · avg trade ${fmt(F.avgTradePct, '%')}`);
console.log(`  cadence: ${K.cadence.automatedSharePct}% automated snapshots · current ${fmt(K.cadence.burstVsMedian, 'x')} the median tx/h`);
console.log(`  vault: ${V.tokenUnchanged ? 'KIMCHI held UNCHANGED' : 'KIMCHI moved'} · SOL ${fmt(V.solDelta)}`);
console.log(`Coins: ${C.coinCount} tracked · top ${C.returns[0] ? C.returns[0].id + ' ' + C.returns[0].returnPct + '%' : 'n/a'} · worst ${C.returns.length ? C.returns[C.returns.length - 1].id + ' ' + C.returns[C.returns.length - 1].returnPct + '%' : 'n/a'}`);
console.log(`  verdicts: ${Object.entries(C.verdicts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
console.log(`Traffic 24h: ${T.last24h.views} views · ${T.last24h.distinctIpHashes} distinct sources · ${T.organicSignal}`);
if (written) console.log(`\nDossier written: ${path.relative(ROOT, written)}`);
