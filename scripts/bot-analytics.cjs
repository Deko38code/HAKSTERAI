#!/usr/bin/env node
'use strict';

/*
 * bot-analytics.cjs — deeper analytics over the Kimchi / coin bot's own accumulated
 * history, plus this box's traffic logs.
 *
 * Read-only by construction: every data file is opened for reading only, nothing is
 * written back into the bots' data, no network call is made, and no credential is
 * printed (there are none in these streams). The single write is a markdown dossier
 * under outputs/, which can be disabled with --no-write.
 *
 *   node scripts/bot-analytics.cjs               # console summary + outputs/bot-analytics-<date>.md
 *   node scripts/bot-analytics.cjs --json        # the derived object as JSON, nothing else
 *   node scripts/bot-analytics.cjs --no-write    # console summary only
 *
 * Sources (all local, all written by the running services):
 *   server/data/kimchi-bot/snapshots.jsonl        KIMCHI token, one row per ~90 s cycle
 *   server/data/kimchi-bot/events.jsonl           KIMCHI alerts
 *   server/data/kimchi-bot/coins/snapshots.jsonl  top-20 coins, one row per ~180 s cycle
 *   server/data/kimchi-bot/coins/events.jsonl     coin alerts
 *   data/site-analytics.jsonl                     first-party site views
 *   server/data/login-events.jsonl                sshd / auth events
 *   server/data/fleet-log.jsonl                   fleet + bot action log
 *
 * Nothing here is a forecast and nothing here is an investment recommendation. Every
 * number is measured from stored rows, or reported as null. A score is a description
 * of the past window, not advice (§10, §13).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const KB = path.join(ROOT, 'server', 'data', 'kimchi-bot');
const COINS = path.join(KB, 'coins');
const F = {
  tokenSnap: path.join(KB, 'snapshots.jsonl'),
  tokenEvents: path.join(KB, 'events.jsonl'),
  coinSnap: path.join(COINS, 'snapshots.jsonl'),
  coinEvents: path.join(COINS, 'events.jsonl'),
  coinState: path.join(COINS, 'state.json'),
  tokenState: path.join(KB, 'state.json'),
  site: path.join(ROOT, 'data', 'site-analytics.jsonl'),
  logins: path.join(ROOT, 'server', 'data', 'login-events.jsonl'),
  fleet: path.join(ROOT, 'server', 'data', 'fleet-log.jsonl'),
};
const OUT_DIR = path.join(ROOT, 'outputs');

const args = new Set(process.argv.slice(2));
const JSON_ONLY = args.has('--json');
const NO_WRITE = args.has('--no-write');

// Piping the summary into head/sed must not surface as a crash.
process.stdout.on('error', (err) => { if (err && err.code === 'EPIPE') process.exit(0); });

/* ---------------------------------------------------------------- primitives */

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

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => {
  if (isNum(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const round = (v, d = 2) => (isNum(v) ? Number(v.toFixed(d)) : null);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
function stdev(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  const v = a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1);
  return Math.sqrt(v);
}
const median = (a) => {
  const s = a.filter(isNum).sort((x, y) => x - y);
  if (!s.length) return null;
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const pctChg = (a, b) => (isNum(a) && isNum(b) && b !== 0 ? (a / b - 1) * 100 : null);
const sum = (a) => a.reduce((s, x) => s + x, 0);
const clampPct = (v) => (isNum(v) ? Math.max(0, Math.min(100, v)) : null);

function percentileRank(sortedAsc, v) {
  if (!sortedAsc.length || !isNum(v)) return null;
  let lo = 0;
  let hi = sortedAsc.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedAsc[mid] <= v) lo = mid + 1; else hi = mid;
  }
  return (lo / sortedAsc.length) * 100;
}

function pearson(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 10) return null;
  const mx = mean(xs.slice(0, n));
  const my = mean(ys.slice(0, n));
  let sxy = 0; let sxx = 0; let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

function maxDrawdown(prices) {
  let peak = -Infinity;
  let worst = 0;
  for (const p of prices) {
    if (!isNum(p)) continue;
    if (p > peak) peak = p;
    if (peak > 0) worst = Math.min(worst, (p / peak - 1) * 100);
  }
  return worst;
}

const fmtUsd = (v, d = 2) => (isNum(v) ? '$' + v.toLocaleString('en-US', { maximumFractionDigits: d }) : '—');
const fmtPct = (v) => (isNum(v) ? (v >= 0 ? '+' : '') + v.toFixed(2) + '%' : '—');
const fmtPctAbs = (v) => (isNum(v) ? v.toFixed(2) + '%' : '—');
const fmtSmall = (v) => {
  if (!isNum(v)) return '—';
  if (v >= 1) return '$' + v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return '$' + v.toPrecision(4);
};
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const isoStamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

/* ------------------------------------------------------------ coin history */

function analyzeCoins() {
  const rows = readJsonl(F.coinSnap);
  const cycles = [];
  for (const row of rows) {
    const t = Date.parse(row.at);
    if (!Number.isFinite(t) || !Array.isArray(row.coins)) continue;
    const m = new Map();
    for (const c of row.coins) {
      if (!c || typeof c.id !== 'string') continue;
      m.set(c.id, {
        price: num(c.priceUsd),
        chg24: num(c.chg24Pct),
        vol: num(c.volume24Usd),
        rank: num(c.rank),
      });
    }
    cycles.push({ t, m });
  }
  cycles.sort((a, b) => a.t - b.t);
  if (!cycles.length) return { coins: [], cycles: 0, spanHours: null, correlatedPairs: [], insightPairs: [] };

  const ids = new Set();
  for (const c of cycles) for (const id of c.m.keys()) ids.add(id);

  // Per-cycle returns, aligned by cycle timestamp, for correlation.
  const retByCycle = new Map(); // t -> Map(id -> ret)
  for (let i = 1; i < cycles.length; i += 1) {
    const prev = cycles[i - 1].m;
    const cur = cycles[i].m;
    const r = new Map();
    for (const [id, row] of cur) {
      const p0 = prev.get(id) ? prev.get(id).price : null;
      if (isNum(p0) && isNum(row.price) && p0 !== 0) r.set(id, row.price / p0 - 1);
    }
    if (r.size) retByCycle.set(cycles[i].t, r);
  }

  const coins = [];
  for (const id of ids) {
    const pts = cycles
      .map((c) => (c.m.has(id) ? { t: c.t, ...c.m.get(id) } : null))
      .filter(Boolean);
    if (pts.length < 3) continue;

    const prices = pts.map((p) => p.price).filter(isNum);
    const rets = [];
    for (let i = 1; i < pts.length; i += 1) {
      const r = pctChg(pts[i].price, pts[i - 1].price);
      if (isNum(r)) rets.push(r / 100);
    }
    const chg = pts.map((p) => p.chg24).filter(isNum);
    const vols = pts.map((p) => p.vol).filter(isNum);
    const ranks = pts.map((p) => p.rank).filter(isNum);

    const first = pts[0];
    const last = pts[pts.length - 1];
    const absChg = mean(chg.map((x) => Math.abs(x)));

    coins.push({
      id,
      samples: pts.length,
      spanHours: round((last.t - first.t) / 3600000, 1),
      priceNow: last.price,
      windowPct: round(pctChg(last.price, first.price)),
      realizedVolPct: isNum(stdev(rets)) ? round(stdev(rets) * 100, 3) : null,
      consistency: isNum(absChg) && absChg > 0 ? round(mean(chg) / absChg, 3) : null,
      upShare: chg.length ? round((chg.filter((x) => x > 0).length / chg.length) * 100, 1) : null,
      volAnomaly: (() => {
        const med = median(vols);
        return isNum(med) && med > 0 && isNum(last.vol) ? round(last.vol / med, 3) : null;
      })(),
      volNowUsd: last.vol,
      volMedianUsd: median(vols),
      rankNow: last.rank,
      rankFirst: first.rank,
      rankDrift: isNum(last.rank) && isNum(first.rank) ? first.rank - last.rank : null,
      drawdownPct: round(maxDrawdown(prices)),
      verdict: null,
    });
  }

  // Collapse duplicate feed entries that share a ticker (the feed can list the same
  // asset under two ids, e.g. binancecoin / binance-coin), keeping the entry with the
  // most samples so percentiles are not double-counted.
  const coinState = readJson(F.coinState, {}) || {};
  const byKey = new Map();
  const deduped = [];
  for (const c of coins) {
    const st = coinState[c.id];
    const symKey = st && typeof st.symbol === 'string' && st.symbol
      ? 'sym:' + st.symbol.toUpperCase() : null;
    const idKey = 'id:' + c.id.replace(/[-_]/g, '').toLowerCase();
    const hit = (symKey && byKey.get(symKey)) || byKey.get(idKey);
    if (hit) {
      // Same asset under another id: keep the longer series' metrics in place.
      if (c.samples > hit.samples) Object.assign(hit, c);
      if (symKey) byKey.set(symKey, hit);
      byKey.set(idKey, hit);
      continue;
    }
    byKey.set(idKey, c);
    if (symKey) byKey.set(symKey, c);
    deduped.push(c);
  }
  coins.length = 0;
  for (const c of deduped) coins.push(c);

  // Composite momentum score: percentile ranks of measured components, then weighted.
  const trendSorted = coins.map((c) => c.windowPct).filter(isNum).sort((a, b) => a - b);
  const consSorted = coins.map((c) => c.consistency).filter(isNum).sort((a, b) => a - b);
  const volSorted = coins.map((c) => c.volAnomaly).filter(isNum).sort((a, b) => a - b);
  const rankSorted = coins.map((c) => c.rankDrift).filter(isNum).sort((a, b) => a - b);

  for (const c of coins) {
    const pTrend = percentileRank(trendSorted, c.windowPct);
    const pCons = percentileRank(consSorted, c.consistency);
    const pVol = percentileRank(volSorted, c.volAnomaly);
    const pRank = percentileRank(rankSorted, c.rankDrift);
    // A near-flat asset (stablecoin, wrapped derivative, dormant feed) has no
    // meaningful momentum: it is labelled flat and kept out of the ranking rather
    // than being pushed to the top by low volatility alone (§10, §13).
    const flat = isNum(c.windowPct) && Math.abs(c.windowPct) < 3
      && (!isNum(c.realizedVolPct) || c.realizedVolPct < 0.3);
    c.flat = flat;

    const parts = [
      [pTrend, 0.4], [pCons, 0.2], [pVol, 0.2], [pRank, 0.2],
    ].filter(([p]) => isNum(p));
    if (!parts.length) {
      c.score = null;
      c.verdict = flat ? 'measured-flat' : null;
      continue;
    }
    const wsum = sum(parts.map(([, w]) => w));
    c.score = round(sum(parts.map(([p, w]) => p * w)) / wsum, 1);
    c.verdict = flat ? 'measured-flat'
      : c.score >= 75 ? 'measured-strong'
        : c.score >= 60 ? 'measured-improving'
          : c.score >= 40 ? 'measured-neutral'
            : c.score >= 25 ? 'measured-weakening'
              : 'measured-negative';
    c.rankScore = c.score;
  }

  coins.sort((a, b) => {
    if (!!a.flat !== !!b.flat) return a.flat ? 1 : -1;
    return (b.score ?? -1) - (a.score ?? -1);
  });

  // Assets whose id marks them as a wrapped / staked / beacon derivative of an
  // underlying: their correlation with the underlying is structural, not insight.
  const DERIVATIVE = /wrapped|staked|lido|beacon|coinbase-wrapped|-20$/i;
  for (const c of coins) c.derivative = DERIVATIVE.test(c.id);

  // Aligned correlation of cycle returns between coin pairs.
  const allPairs = [];
  const idList = coins.map((c) => c.id);
  for (let i = 0; i < idList.length; i += 1) {
    for (let j = i + 1; j < idList.length; j += 1) {
      const a = idList[i];
      const b = idList[j];
      const xs = []; const ys = [];
      for (const r of retByCycle.values()) {
        if (r.has(a) && r.has(b)) { xs.push(r.get(a)); ys.push(r.get(b)); }
      }
      const r = pearson(xs, ys);
      if (isNum(r)) {
        allPairs.push({
          a, b, r: round(r, 3), n: xs.length,
          derivative: DERIVATIVE.test(a) || DERIVATIVE.test(b),
        });
      }
    }
  }
  const byStrength = (x, y) => Math.abs(y.r) - Math.abs(x.r);
  const correlatedPairs = allPairs.filter((p) => Math.abs(p.r) >= 0.75).sort(byStrength).slice(0, 10);
  // The interesting couplings are between genuinely different assets; a wrapped or
  // staked copy of the same underlying trivially tracks it.
  const insightPairs = allPairs.filter((p) => !p.derivative && Math.abs(p.r) >= 0.6).sort(byStrength).slice(0, 5);

  const spanHours = round((cycles[cycles.length - 1].t - cycles[0].t) / 3600000, 2);
  return { coins, cycles: cycles.length, spanHours, correlatedPairs, insightPairs };
}

/* -------------------------------------------------------- coin alert stats */

function analyzeCoinEvents() {
  const rows = readJsonl(F.coinEvents);
  const byKind = {};
  const bySev = {};
  const byCoin = {};
  const hourHist = new Array(24).fill(0);
  let first = null; let last = null;
  for (const e of rows) {
    if (e.kind) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    if (e.sev) bySev[e.sev] = (bySev[e.sev] || 0) + 1;
    // "baseline" fires once per newly-listed coin and would swamp both the per-coin
    // activity count and the hour histogram; it is counted in byKind only.
    const structural = e.kind === 'baseline';
    if (!structural && (e.symbol || e.coin)) {
      const k = e.symbol || e.coin;
      byCoin[k] = (byCoin[k] || 0) + 1;
    }
    const t = Date.parse(e.at);
    if (Number.isFinite(t)) {
      if (!structural) hourHist[new Date(t).getUTCHours()] += 1;
      if (first === null || t < first) first = t;
      if (last === null || t > last) last = t;
    }
  }
  const topCoins = Object.entries(byCoin).sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([coin, count]) => ({ coin, count }));
  const peakHour = hourHist.indexOf(Math.max(...hourHist));
  return {
    total: rows.length,
    spanHours: first !== null && last !== null ? round((last - first) / 3600000, 1) : null,
    byKind,
    bySev,
    topCoins,
    hourHist,
    peakHourUtc: hourHist.some((n) => n > 0) ? peakHour : null,
    peakHourCount: hourHist.some((n) => n > 0) ? hourHist[peakHour] : 0,
  };
}

/* ------------------------------------------------------------ KIMCHI token */

function analyzeToken() {
  const rows = readJsonl(F.tokenSnap);
  const pts = [];
  for (const r of rows) {
    const t = Date.parse(r.at);
    const m = r.market || {};
    if (!Number.isFinite(t)) continue;
    const buys = num(m.buys24);
    const sells = num(m.sells24);
    pts.push({
      t,
      price: num(m.priceUsd),
      mainLiq: num(m.mainLiqUsd),
      totalLiq: num(m.totalLiqUsd),
      vol24: num(m.vol24Usd),
      tx24: num(m.tx24),
      buys,
      sells,
      buyRatio: isNum(buys) && isNum(sells) && buys + sells > 0 ? buys / (buys + sells) : null,
      txPerHour: r.cadence ? num(r.cadence.txPerHour) : null,
      verdict: r.cadence && typeof r.cadence.verdict === 'string' ? r.cadence.verdict : null,
      concentration: r.concentration ?? null,
    });
  }
  pts.sort((a, b) => a.t - b.t);
  if (!pts.length) return null;

  const first = pts[0];
  const last = pts[pts.length - 1];
  const prices = pts.map((p) => p.price).filter(isNum);
  const liq = pts.map((p) => p.totalLiq).filter(isNum);
  const mainLiq = pts.map((p) => p.mainLiq).filter(isNum);

  const verdictCounts = {};
  for (const p of pts) if (p.verdict) verdictCounts[p.verdict] = (verdictCounts[p.verdict] || 0) + 1;

  // Next-cycle move grouped by the cadence verdict that preceded it.
  const byVerdictNextMove = {};
  for (let i = 0; i < pts.length - 1; i += 1) {
    const v = pts[i].verdict;
    if (!v) continue;
    const r = pctChg(pts[i + 1].price, pts[i].price);
    if (!isNum(r)) continue;
    if (!byVerdictNextMove[v]) byVerdictNextMove[v] = [];
    byVerdictNextMove[v].push(r);
  }
  const nextMoveByVerdict = Object.entries(byVerdictNextMove).map(([verdict, arr]) => ({
    verdict,
    samples: arr.length,
    meanNextPct: round(mean(arr), 3),
    medianNextPct: round(median(arr), 3),
    upSharePct: round((arr.filter((x) => x > 0).length / arr.length) * 100, 1),
  })).sort((a, b) => b.samples - a.samples);

  const firstBuy = pts.slice(0, Math.min(50, pts.length)).map((p) => p.buyRatio).filter(isNum);
  const lastBuy = pts.slice(-Math.min(50, pts.length)).map((p) => p.buyRatio).filter(isNum);

  const priceWindowPct = round(pctChg(last.price, first.price));
  const liqWindowPct = round(pctChg(last.totalLiq, first.totalLiq));
  let divergence = null;
  if (isNum(priceWindowPct) && isNum(liqWindowPct)) {
    if (priceWindowPct < 0 && liqWindowPct > 0) divergence = 'price-down / liquidity-up (liquidity absorbing)';
    else if (priceWindowPct > 0 && liqWindowPct < 0) divergence = 'price-up / liquidity-down (thin book rally)';
    else divergence = 'price and liquidity move together';
  }

  // Whale movement from the token alert stream.
  const events = readJsonl(F.tokenEvents);
  const whale = { solEvents: 0, tokenEvents: 0, netSol: 0, regimeFlips: 0, priceAlerts: 0, liquidityAlerts: 0 };
  for (const e of events) {
    if (e.kind === 'whale-sol') {
      whale.solEvents += 1;
      if (e.data && isNum(e.data.from) && isNum(e.data.to)) whale.netSol += e.data.to - e.data.from;
    } else if (e.kind === 'whale-token') whale.tokenEvents += 1;
    else if (e.kind === 'regime') whale.regimeFlips += 1;
    else if (e.kind === 'price') whale.priceAlerts += 1;
    else if (e.kind === 'liquidity') whale.liquidityAlerts += 1;
  }
  whale.netSol = round(whale.netSol, 4);

  const accounts = (events.find((e) => Array.isArray(e.accounts)) || {}).accounts || null;

  return {
    samples: pts.length,
    spanHours: round((last.t - first.t) / 3600000, 1),
    priceNow: last.price,
    priceWindowPct,
    priceLow: prices.length ? Math.min(...prices) : null,
    priceHigh: prices.length ? Math.max(...prices) : null,
    drawdownPct: round(maxDrawdown(prices)),
    totalLiqNow: last.totalLiq,
    mainLiqNow: last.mainLiq,
    liqWindowPct,
    liqLow: liq.length ? Math.min(...liq) : null,
    liqHigh: liq.length ? Math.max(...liq) : null,
    vol24Now: last.vol24,
    vol24Median: median(pts.map((p) => p.vol24).filter(isNum)),
    tx24Now: last.tx24,
    txPerHourNow: last.txPerHour,
    buyRatioFirst: round(mean(firstBuy), 4),
    buyRatioLast: round(mean(lastBuy), 4),
    verdictCounts,
    nextMoveByVerdict,
    divergence,
    whale,
    concentration: last.concentration,
    watchAccounts: accounts,
  };
}

/* ------------------------------------------------------------------ traffic */

function isPrivateIp(ip) {
  if (!ip || typeof ip !== 'string') return false;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^127\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip === '::1' || /^fe80:/i.test(ip) || /^fc|^fd/i.test(ip)) return true;
  return false;
}

function maskIp(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  if (isPrivateIp(ip)) return ip; // this box's own LAN / loopback, shown as-is
  const parts = ip.split('.');
  if (parts.length === 4) return parts.slice(0, 3).join('.') + '.x';
  return ip.slice(0, 10) + '…';
}

function topN(counts, n = 5) {
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ key: k, count: v }));
}

function analyzeSite() {
  const rows = readJsonl(F.site);
  const paths = {};
  const visitors = new Set();
  const ipHashes = new Set();
  const byDay = {};
  const byHour = new Array(24).fill(0);
  let first = null; let last = null;
  for (const r of rows) {
    if (r.kind && r.kind !== 'view') continue;
    if (typeof r.path === 'string') paths[r.path] = (paths[r.path] || 0) + 1;
    if (r.visitor) visitors.add(r.visitor);
    if (r.ipHash) ipHashes.add(r.ipHash);
    const t = num(r.at);
    if (Number.isFinite(t)) {
      byDay[isoDay(t)] = (byDay[isoDay(t)] || 0) + 1;
      byHour[new Date(t).getUTCHours()] += 1;
      if (first === null || t < first) first = t;
      if (last === null || t > last) last = t;
    }
  }
  const peakHour = byHour.indexOf(Math.max(...byHour));
  return {
    views: rows.length,
    visitors: visitors.size,
    ipHashes: ipHashes.size,
    topPaths: topN(paths, 8),
    byDay,
    peakHourUtc: byHour.some((n) => n > 0) ? peakHour : null,
    peakHourCount: byHour.some((n) => n > 0) ? byHour[peakHour] : 0,
    spanHours: first !== null && last !== null ? round((last - first) / 3600000, 1) : null,
  };
}

function analyzeLogins() {
  const rows = readJsonl(F.logins);
  const byKind = {};
  const byMethod = {};
  const ipCounts = {};
  const userCounts = {};
  const attemptedUsers = {};
  const hostCounts = {};
  let privateEvents = 0;
  let first = null; let last = null;
  for (const r of rows) {
    if (r.kind) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    if (r.method) byMethod[r.method] = (byMethod[r.method] || 0) + 1;
    if (r.ip) {
      const masked = maskIp(r.ip);
      ipCounts[masked] = (ipCounts[masked] || 0) + 1;
      if (isPrivateIp(r.ip)) privateEvents += 1;
    }
    if (r.user) {
      userCounts[r.user] = (userCounts[r.user] || 0) + 1;
      // Only a rejected attempt is evidence of probing; a successful sign-in by the
      // owner's own name is normal traffic and must never be labelled as an attack.
      if (r.kind === 'invalid' || r.kind === 'failure') {
        attemptedUsers[r.user] = (attemptedUsers[r.user] || 0) + 1;
      }
    }
    if (r.host) hostCounts[r.host] = (hostCounts[r.host] || 0) + 1;
    const t = Date.parse(r.ts);
    if (Number.isFinite(t)) {
      if (first === null || t < first) first = t;
      if (last === null || t > last) last = t;
    }
  }
  return {
    total: rows.length,
    byKind,
    byMethod,
    topIps: topN(ipCounts, 6),
    topUsers: topN(userCounts, 6),
    topAttemptedUsers: topN(attemptedUsers, 6),
    topHosts: topN(hostCounts, 4),
    privateSharePct: rows.length ? round((privateEvents / rows.length) * 100, 1) : null,
    spanDays: first !== null && last !== null ? round((last - first) / 86400000, 1) : null,
  };
}

function analyzeFleet() {
  const rows = readJsonl(F.fleet);
  const bySite = {};
  const byBox = {};
  const byKind = {};
  const byAgent = {};
  let failures = 0;
  for (const r of rows) {
    if (r.site) bySite[r.site] = (bySite[r.site] || 0) + 1;
    if (r.box) byBox[r.box] = (byBox[r.box] || 0) + 1;
    if (r.kind) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
    if (r.agent) byAgent[r.agent] = (byAgent[r.agent] || 0) + 1;
    const text = String(r.action || '') + ' ' + String(r.detail || '');
    if (/fail|error|blocked|held|timeout/i.test(text)) failures += 1;
  }
  return {
    total: rows.length,
    bySite,
    byBox,
    byKind,
    topAgents: topN(byAgentsSafe(byAgent), 6),
    failureish: failures,
  };
}

function byAgentsSafe(m) { return m; }

/* -------------------------------------------------------------- discoveries */

function buildDiscoveries(coins, coinEvents, token, site, logins) {
  const out = [];
  const movers = coins.coins.filter((c) => !c.flat && isNum(c.score));

  // The strongest coupling between two genuinely different assets. A wrapped/staked
  // copy of the same underlying always correlates ~1.0 and teaches nothing.
  const insightPair = coins.insightPairs && coins.insightPairs[0];
  if (insightPair) {
    out.push({
      kind: 'coupling',
      text: `${insightPair.a} and ${insightPair.b} move together most tightly among unrelated assets (r=${insightPair.r} over ${insightPair.n} cycles) — a position in one carries the other's move.`,
    });
  }

  const top = movers[0];
  if (top) {
    out.push({
      kind: 'leader',
      text: `${top.id} carries the strongest measured momentum score (${top.score}) on a ${fmtPct(top.windowPct)} window move with ${top.upShare}% up-cycles.`,
    });
  }
  const worst = movers[movers.length - 1];
  if (worst) {
    out.push({
      kind: 'laggard',
      text: `${worst.id} carries the weakest measured score (${worst.score}): ${fmtPct(worst.windowPct)} window, ${fmtPct(worst.drawdownPct)} max drawdown.`,
    });
  }

  const volSpike = movers
    .filter((c) => !c.derivative && isNum(c.volAnomaly) && c.volAnomaly > 1.5)
    .sort((a, b) => b.volAnomaly - a.volAnomaly)[0];
  if (volSpike) {
    out.push({
      kind: 'volume',
      text: `${volSpike.id} is trading at ${volSpike.volAnomaly}× its own median cycle volume — the strongest volume read among assets that are actually moving.`,
    });
  }

  if (isNum(coinEvents.peakHourUtc)) {
    out.push({
      kind: 'alert-clock',
      text: `Coin alerts cluster at ${String(coinEvents.peakHourUtc).padStart(2, '0')}:00 UTC (${coinEvents.peakHourCount} of ${coinEvents.total}) — that hour is when the board is busiest, not necessarily when it is most informative.`,
    });
  }

  if (token) {
    const topVerdict = token.nextMoveByVerdict.find((v) => v.verdict === 'automated');
    const humanVerdict = token.nextMoveByVerdict.find((v) => v.verdict === 'human-paced');
    if (topVerdict && humanVerdict) {
      out.push({
        kind: 'cadence',
        text: `KIMCHI's next-cycle move averages ${fmtPct(topVerdict.meanNextPct)} after an automated-tx cycle vs ${fmtPct(humanVerdict.meanNextPct)} after a human-paced one (n=${topVerdict.samples}/${humanVerdict.samples}) — cadence alone is a weak predictor, not a signal.`,
      });
    }
    if (token.divergence) {
      out.push({ kind: 'kimchi', text: `KIMCHI price/liquidity read: ${token.divergence} over the window.` });
    }
    if (token.whale.regimeFlips) {
      out.push({
        kind: 'whale',
        text: `KIMCHI cadence regime flipped ${token.whale.regimeFlips} times and the watched vault moved ${token.whale.netSol >= 0 ? '+' : ''}${token.whale.netSol} SOL net — the two watched accounts are the only on-chain actors the bot can see.`,
      });
    }
  }

  if (isNum(site.peakHourUtc) && site.views) {
    out.push({
      kind: 'traffic',
      text: `Site traffic peaks at ${String(site.peakHourUtc).padStart(2, '0')}:00 UTC (${site.peakHourCount} views); ${site.visitors} distinct visitors over ${site.spanHours}h.`,
    });
  }

  const attempted = logins.topAttemptedUsers && logins.topAttemptedUsers[0];
  if (attempted && attempted.count > 0) {
    out.push({
      kind: 'auth',
      text: `The most-rejected login name is "${attempted.key}" (${attempted.count} rejected attempts) — that is the shape of a probe, not a user.`,
    });
  }

  return out;
}

/* ------------------------------------------------------------------- report */

function buildReport() {
  const coins = analyzeCoins();
  const coinEvents = analyzeCoinEvents();
  const token = analyzeToken();
  const site = analyzeSite();
  const logins = analyzeLogins();
  const fleet = analyzeFleet();
  const discoveries = buildDiscoveries(coins, coinEvents, token, site, logins);

  return {
    generatedAt: new Date().toISOString(),
    window: {
      coinCycles: coins.cycles,
      coinSpanHours: coins.spanHours,
      tokenSamples: token ? token.samples : 0,
      tokenSpanHours: token ? token.spanHours : 0,
    },
    coins,
    coinEvents,
    token,
    traffic: { site, logins, fleet },
    discoveries,
    gaps: [
      token && token.concentration === null
        ? 'KIMCHI holder concentration is null: the free Solana RPC rate-limits the largest-accounts call, so it reports nothing rather than guessing.'
        : null,
      'No wallet, private key, seed phrase or exchange API key exists anywhere in these streams — the bots are read-only sentinels and cannot place a trade.',
      'Scores describe the stored window; they are not a forecast and not a recommendation.',
    ].filter(Boolean),
  };
}

/* ------------------------------------------------------------------- output */

function renderMarkdown(r) {
  const L = [];
  const push = (s = '') => L.push(s);

  push('# Bot analytics — Kimchi / coin stack + traffic');
  push();
  push(`_Generated ${r.generatedAt} · read-only over the bots' own stored history and this box's traffic logs._`);
  push();
  push('Nothing here is a forecast or an investment recommendation. Every figure is measured from stored rows or reported as null.');
  push();

  push('## Window');
  push();
  push(`- Coin cycles: **${r.window.coinCycles}** over **${r.window.coinSpanHours}h**`);
  push(`- KIMCHI token samples: **${r.window.tokenSamples}** over **${r.window.tokenSpanHours}h**`);
  push(`- Coin alerts: **${r.coinEvents.total}** · Site views: **${r.traffic.site.views}** · Auth events: **${r.traffic.logins.total}** · Fleet actions: **${r.traffic.fleet.total}**`);
  push();

  push('## Coin scorecards (measured, not advice)');
  push();
  push('Score = percentile blend: 40% window move, 20% trend consistency, 20% volume-vs-own-median, 20% rank drift.');
  push();
  push('| Coin | Score | Window | Vol | Up-cycles | Vol×median | Rank Δ | Max DD | Verdict |');
  push('|---|---|---|---|---|---|---|---|---|');
  for (const c of r.coins.coins) {
    push(`| ${c.id} | ${c.score ?? '—'} | ${fmtPct(c.windowPct)} | ${fmtPctAbs(c.realizedVolPct)} | ${c.upShare ?? '—'}% | ${c.volAnomaly ?? '—'}× | ${c.rankDrift ?? '—'} | ${fmtPct(c.drawdownPct)} | ${c.verdict ?? '—'} |`);
  }
  push();
  push('Assets labelled `measured-flat` moved less than 3% over the window with sub-0.3% cycle volatility (stablecoins, wrapped derivatives, dormant feeds). They are listed at the bottom and excluded from the ranking and from the findings.');
  push();

  if (r.coins.correlatedPairs.length) {
    push('## Co-movement (aligned cycle returns)');
    push();
    for (const p of r.coins.correlatedPairs) {
      push(`- **${p.a} ↔ ${p.b}**: r=${p.r} (n=${p.n})${p.derivative ? ' · wrapped/staked derivative of the same underlying — structural, not insight' : ''}`);
    }
    push();
  }

  push('## Coin alert stream');
  push();
  push(`Total **${r.coinEvents.total}** over ${r.coinEvents.spanHours}h. By severity: ${Object.entries(r.coinEvents.bySev).map(([k, v]) => `${k}=${v}`).join(', ') || '—'}.`);
  push();
  push('By kind: ' + (Object.entries(r.coinEvents.byKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' · ') || '—'));
  push();
  push('Most active coins: ' + (r.coinEvents.topCoins.map((c) => `${c.coin} ${c.count}`).join(' · ') || '—'));
  push();
  if (isNum(r.coinEvents.peakHourUtc)) {
    push(`Peak alert hour: **${String(r.coinEvents.peakHourUtc).padStart(2, '0')}:00 UTC** (${r.coinEvents.peakHourCount} events).`);
    push();
  }

  if (r.token) {
    const t = r.token;
    push('## KIMCHI token');
    push();
    push(`- Price **${fmtSmall(t.priceNow)}** · window **${fmtPct(t.priceWindowPct)}** · drawdown **${fmtPct(t.drawdownPct)}**`);
    push(`- Liquidity **${fmtUsd(t.totalLiqNow, 0)}** total / **${fmtUsd(t.mainLiqNow, 0)}** main · window **${fmtPct(t.liqWindowPct)}** (low ${fmtUsd(t.liqLow, 0)} → high ${fmtUsd(t.liqHigh, 0)})`);
    push(`- 24h volume **${fmtUsd(t.vol24Now, 0)}** vs median **${fmtUsd(t.vol24Median, 0)}** · tx/24h **${t.tx24Now ?? '—'}** · tx/h now **${t.txPerHourNow ?? '—'}**`);
    push(`- Buy share of trades: **${t.buyRatioFirst !== null ? (t.buyRatioFirst * 100).toFixed(1) + '%' : '—'}** (first 50 samples) → **${t.buyRatioLast !== null ? (t.buyRatioLast * 100).toFixed(1) + '%' : '—'}** (last 50)`);
    push(`- Cadence verdicts: ${Object.entries(t.verdictCounts).map(([k, v]) => `${k}=${v}`).join(' · ') || '—'}`);
    push(`- Divergence: **${t.divergence || '—'}**`);
    push(`- Watch: whale SOL events **${t.whale.solEvents}** (net **${t.whale.netSol >= 0 ? '+' : ''}${t.whale.netSol} SOL**), whale token events **${t.whale.tokenEvents}**, regime flips **${t.whale.regimeFlips}**, price alerts **${t.whale.priceAlerts}**, liquidity alerts **${t.whale.liquidityAlerts}**`);
    push(`- Holder concentration: **${t.concentration === null ? 'null (RPC rate-limited — not guessed)' : JSON.stringify(t.concentration)}**`);
    push();
    if (t.nextMoveByVerdict.length) {
      push('Next-cycle move by cadence verdict (measured):');
      push();
      push('| Verdict | Samples | Mean next | Median next | Up-share |');
      push('|---|---|---|---|---|');
      for (const v of t.nextMoveByVerdict) push(`| ${v.verdict} | ${v.samples} | ${fmtPct(v.meanNextPct)} | ${fmtPct(v.medianNextPct)} | ${v.upSharePct}% |`);
      push();
    }
  }

  push('## Traffic');
  push();
  push(`**Site:** ${r.traffic.site.views} views · ${r.traffic.site.visitors} visitors · ${r.traffic.site.ipHashes} distinct IP hashes over ${r.traffic.site.spanHours}h`);
  if (r.traffic.site.topPaths.length) {
    push();
    push('Top paths: ' + r.traffic.site.topPaths.map((p) => `\`${p.key}\` ${p.count}`).join(' · '));
  }
  push();
  push(`**Auth:** ${r.traffic.logins.total} events over ${r.traffic.logins.spanDays}d · ${r.traffic.logins.privateSharePct}% from LAN/loopback`);
  push();
  push('By kind: ' + (Object.entries(r.traffic.logins.byKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' · ') || '—'));
  push();
  if (r.traffic.logins.topAttemptedUsers && r.traffic.logins.topAttemptedUsers.length) {
    push('Most-rejected login names (probe shape): ' + r.traffic.logins.topAttemptedUsers.map((u) => `\`${u.key}\` ${u.count}`).join(' · '));
    push();
  }
  if (r.traffic.logins.topUsers.length) {
    push('Most-seen login names (any result): ' + r.traffic.logins.topUsers.map((u) => `\`${u.key}\` ${u.count}`).join(' · '));
    push();
  }
  if (r.traffic.logins.topIps.length) {
    push('Top source IPs (public masked to /24): ' + r.traffic.logins.topIps.map((i) => `${i.key} ${i.count}`).join(' · '));
    push();
  }
  push(`**Fleet:** ${r.traffic.fleet.total} actions · ${r.traffic.fleet.failureish} failure-shaped`);
  push();
  push('By site: ' + (Object.entries(r.traffic.fleet.bySite).map(([k, v]) => `${k}=${v}`).join(' · ') || '—'));
  push();

  push('## What the data reveals (measured findings)');
  push();
  if (r.discoveries.length) {
    for (const d of r.discoveries) push(`- ${d.text}`);
  } else {
    push('- Nothing notable measured this window.');
  }
  push();

  push('## Gaps and limits');
  push();
  for (const g of r.gaps) push(`- ${g}`);
  push();

  return L.join('\n');
}

function consoleSummary(r) {
  const out = [];
  out.push(`window: ${r.window.coinCycles} coin cycles / ${r.window.coinSpanHours}h · ${r.window.tokenSamples} token samples`);
  const rankable = r.coins.coins.filter((c) => !c.flat && isNum(c.score));
  const top = rankable.slice(0, 5);
  out.push('top measured scores: ' + top.map((c) => `${c.id} ${c.score}`).join(' · '));
  const bottom = rankable.slice(-3).reverse();
  out.push('weakest:           ' + bottom.map((c) => `${c.id} ${c.score}`).join(' · '));
  if (r.token) {
    out.push(`KIMCHI: ${fmtSmall(r.token.priceNow)} ${fmtPct(r.token.priceWindowPct)} · liq ${fmtUsd(r.token.totalLiqNow, 0)} ${fmtPct(r.token.liqWindowPct)} · ${r.token.divergence || ''}`);
  }
  out.push(`traffic: ${r.traffic.site.views} views / ${r.traffic.site.visitors} visitors · ${r.traffic.logins.total} auth events · ${r.traffic.fleet.total} fleet actions`);
  out.push('findings:');
  for (const d of r.discoveries.slice(0, 6)) out.push(`  • ${d.text}`);
  return out.join('\n');
}

/* --------------------------------------------------------------------- main */

function main() {
  const report = buildReport();

  if (JSON_ONLY) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }

  if (!NO_WRITE) {
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const file = path.join(OUT_DIR, `bot-analytics-${isoDay(Date.now())}.md`);
      fs.writeFileSync(file, renderMarkdown(report) + '\n');
      process.stdout.write(consoleSummary(report) + '\n\n');
      process.stdout.write(`dossier: ${path.relative(ROOT, file)}\n`);
    } catch (err) {
      process.stdout.write(consoleSummary(report) + '\n\n');
      process.stderr.write(`could not write dossier: ${err.message}\n`);
    }
  } else {
    process.stdout.write(consoleSummary(report) + '\n');
  }
}

main();
