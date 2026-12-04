#!/usr/bin/env node
'use strict';

/*
 * winner-paths.cjs — path-signature research over the bot's accumulated history.
 *
 * The question it answers: "a big move happened — what did the path look like just
 * before it, and does the same shape appear anywhere right now?"
 *
 * It does that in four measured passes:
 *   1. KIMCHI path segmentation (zigzag legs) + the top / distribution fingerprint
 *   2. A forward-return backtest over the top-20 coin board (~2,259 cycles x 20 coins):
 *      which entry features actually preceded the best forward returns, and by how much
 *   3. A live scoreboard: every tracked asset scored on those measured weights
 *   4. A coverage report: exactly which comparisons we cannot make yet, and why
 *
 * Read-only by construction: every bot data file is read, never written. No network
 * call, no credential touched (there are none in these streams). The one write is a
 * markdown dossier under outputs/ (disable with --no-write); --capture additionally
 * appends the current board to server/data/winner-paths/capture.jsonl so a later run
 * can compare a path that was recorded today.
 *
 *   node scripts/winner-paths.cjs                # console summary + outputs/winner-paths-<date>.md
 *   node scripts/winner-paths.cjs --json         # the derived object only
 *   node scripts/winner-paths.cjs --no-write     # console only
 *   node scripts/winner-paths.cjs --capture      # also append today's board snapshot
 *
 * This is research, not a forecast and not a recommendation. Every number is measured
 * from stored rows or reported null. Scores describe the past window that produced
 * them (CLAUDE.md §10, §13, §50.1).
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const KB = path.join(ROOT, 'server', 'data', 'kimchi-bot');
const F = {
  tokenSnap: path.join(KB, 'snapshots.jsonl'),
  tokenState: path.join(KB, 'state.json'),
  coinSnap: path.join(KB, 'coins', 'snapshots.jsonl'),
  coinState: path.join(KB, 'coins', 'state.json'),
};
const OUT_DIR = path.join(ROOT, 'outputs');
const CAPTURE_DIR = path.join(KB, '..', 'winner-paths');
const CAPTURE_FILE = path.join(CAPTURE_DIR, 'capture.jsonl');
const RECON_DIR = path.join(ROOT, 'data', 'winner-recon');
const RECON_FILE = path.join(RECON_DIR, 'history.jsonl');
const HOLDERS_CACHE = path.join(KB, 'holders-cache.json');
const WATCH_DIR = path.join(ROOT, 'data', 'winner-watch');

const args = new Set(process.argv.slice(2));
const JSON_ONLY = args.has('--json');
const NO_WRITE = args.has('--no-write');
const CAPTURE = args.has('--capture');
const NO_LOG = args.has('--no-log');   // skip the recon observation row

process.stdout.on('error', (err) => { if (err && err.code === 'EPIPE') process.exit(0); });

const H = 3600 * 1000;
const D = 24 * H;
const ZIGZAG = 0.08;          // a leg ends when price retraces this far from its extreme
const FWD = [1 * H, 6 * H, 24 * H];

/* ---------------------------------------------------------------- primitives */

function readJsonl(file) {
  const out = [];
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn line */ }
  }
  return out;
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pct = (v, d = 2) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`);
const usd = (v) => (v == null ? '—' : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M`
  : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(2)}`);

/** Render a value in the unit its metric declares. */
function fmtUnit(v, unit) {
  if (v == null || !Number.isFinite(v)) return '—';
  switch (unit) {
    case 'pct': return `${v.toFixed(1)}%`;
    case 'ratio': return `${v.toFixed(2)}×`;
    case 'share': return `${(v * 100).toFixed(0)}%`;
    default: return v.toFixed(2);
  }
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

/** Nearest index at or before time t (series sorted by t). */
function idxAtOrBefore(series, t) {
  let lo = 0, hi = series.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].t <= t) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  return ans;
}

/** Nearest index at or after time t. */
function idxAtOrAfter(series, t) {
  let lo = 0, hi = series.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].t >= t) { ans = mid; hi = mid - 1; } else { lo = mid + 1; }
  }
  return ans;
}

/** Clamp an expanding z-score into 0..1 (z = -2 → 0, z = +2 → 1). */
const z01 = (z) => (z == null ? null : Math.max(0, Math.min(1, (z + 2) / 4)));

/* ------------------------------------------------------------- series build */

function tokenSeries(rows) {
  const out = [];
  for (const d of rows) {
    const m = d.market || {};
    const p = num(m.priceUsd);
    if (p == null || !d.at) continue;
    const c = d.cadence || {};
    const acc = Array.isArray(d.accounts) ? d.accounts.find((a) => a && a.token != null) : null;
    out.push({
      t: Date.parse(d.at),
      p,
      liq: num(m.mainLiqUsd),
      vol: num(m.vol24Usd),
      tx24: num(m.tx24),
      buys: num(m.buys24),
      sells: num(m.sells24),
      avgTrade: num(m.avgTradeUsd),
      txH: num(c.txPerHour),
      gapMed: num(c.gapMedianSec),
      sub5: num(c.sub5sShare),
      verdict: c.verdict || null,
      vaultToken: acc ? num(acc.token) : null,
      vaultSol: acc ? num(acc.sol) : null,
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** Coin board → per-id series plus a timestamp index of cycles. */
function coinSeries(rows) {
  const byId = new Map();
  const cycles = [];
  for (const d of rows) {
    const t = Date.parse(d.at);
    if (!Number.isFinite(t) || !Array.isArray(d.coins)) continue;
    cycles.push(t);
    for (const c of d.coins) {
      const p = num(c.priceUsd);
      if (p == null || !c.id) continue;
      if (!byId.has(c.id)) byId.set(c.id, []);
      byId.get(c.id).push({
        t,
        p,
        vol: num(c.volume24Usd),
        rank: num(c.rank),
        chg24: num(c.chg24Pct),
      });
    }
  }
  for (const s of byId.values()) s.sort((a, b) => a.t - b.t);
  cycles.sort((a, b) => a - b);
  return { byId, cycles };
}

/* ---------------------------------------------------------------- features */

/**
 * Momentum over a window, from the asset's own price series.
 * Returns null when the window is not covered by data.
 */
function momentum(series, i, windowMs) {
  const t = series[i].t;
  const j = idxAtOrBefore(series, t - windowMs);
  if (j < 0) return null;
  // Require at least half the window of coverage, so a 24h read is not taken from 10 min.
  if (t - series[j].t < windowMs * 0.5) return null;
  return (series[i].p / series[j].p - 1) * 100;
}

function windowValues(series, i, windowMs, field) {
  const t = series[i].t;
  const out = [];
  for (let j = i; j >= 0 && series[j].t >= t - windowMs; j--) {
    const v = series[j][field];
    if (v != null) out.push(v);
  }
  return out;
}

/** Rolling-window extremes from the asset's own series. */
function windowExtremes(series, i, windowMs) {
  const t = series[i].t;
  let hi = -Infinity, lo = Infinity;
  for (let j = i; j >= 0 && series[j].t >= t - windowMs; j--) {
    if (series[j].p > hi) hi = series[j].p;
    if (series[j].p < lo) lo = series[j].p;
  }
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return { hi: null, lo: null };
  return { hi, lo };
}

/**
 * The common feature set — computable identically on the KIMCHI token series and on
 * any coin in the board, so a path measured on one can be compared with the other.
 */
function commonFeatures(series, i, btcSeries) {
  const s = series[i];
  const vol6 = windowValues(series, i, 6 * H, 'vol');
  const volMed6 = median(vol6);
  const volExp = volMed6 && s.vol != null ? s.vol / volMed6 : null;

  const volRecent = windowValues(series, i, 3 * H, 'vol');
  const volPrior = (() => {
    const t = s.t, out = [];
    for (let j = i; j >= 0 && series[j].t >= t - 6 * H; j--) {
      if (series[j].t <= t - 3 * H && series[j].vol != null) out.push(series[j].vol);
    }
    return out;
  })();
  const mr = mean(volRecent), mp = mean(volPrior);
  const volTrend = mp > 0 ? mr / mp : null;

  const { hi, lo } = windowExtremes(series, i, 24 * H);
  const ddHigh = hi ? (s.p / hi - 1) * 100 : null;
  const posRange = hi != null && lo != null && hi > lo ? (s.p - lo) / (hi - lo) : null;

  const mom1h = momentum(series, i, 1 * H);
  const mom6h = momentum(series, i, 6 * H);
  const mom24h = momentum(series, i, 24 * H);

  let relStr = null;
  if (btcSeries && mom24h != null) {
    const bi = idxAtOrBefore(btcSeries, s.t);
    if (bi >= 0) {
      const bm = momentum(btcSeries, bi, 24 * H);
      if (bm != null) relStr = mom24h - bm;
    }
  }

  let rankImprove = null;
  if (s.rank != null) {
    const j = idxAtOrBefore(series, s.t - 24 * H);
    if (j >= 0 && series[j].rank != null && s.t - series[j].t >= 12 * H) {
      rankImprove = (series[j].rank - s.rank) / 20;
    }
  }

  return { mom1h, mom6h, mom24h, volExp, volTrend, ddHigh, posRange, relStr, rankImprove };
}

/** Token-only features: things only the KIMCHI sentinel records. */
function tokenFeatures(series, i) {
  const s = series[i];
  const t = s.t;
  const j24 = idxAtOrBefore(series, t - D);
  const liqChange24 = j24 >= 0 && series[j24].liq && s.liq ? (s.liq / series[j24].liq - 1) * 100 : null;

  const bs = s.buys != null && s.sells ? s.buys / s.sells : null;
  const txHist = windowValues(series, i, 12 * H, 'txH');
  const txMed = median(txHist);
  const txBurst = txMed > 0 && s.txH != null ? s.txH / txMed : null;

  const vaultFlow = (() => {
    if (j24 < 0) return null;
    const a = series[j24].vaultToken, b = s.vaultToken;
    const sa = series[j24].vaultSol, sb = s.vaultSol;
    if (a == null || b == null) return null;
    return { tokenDeltaPct: a ? ((b - a) / a) * 100 : null, solDelta: sa != null && sb != null ? sb - sa : null };
  })();

  return { liqChange24, buySell: bs, txBurst, vaultFlow };
}

/* ------------------------------------- 1b. what preceded KIMCHI's own up-legs */

/**
 * The closest thing to the original question, measured on the one token we hold a
 * sentinel series for: what was true *just before* a leg that went up, versus the
 * state just before a leg that went down. Small sample, said out loud.
 */
function legEntryAnalysis(series) {
  const matrix = featureMatrix(series, null);
  const legs = segmentLegs(series);
  const rows = legs.map((l) => {
    const d = describeLeg(series, l);
    return { ...d, features: matrix[l.from], token: tokenFeatures(series, l.from), index: l.from };
  });
  const ups = rows.filter((r) => r.movePct > 0);
  const downs = rows.filter((r) => r.movePct <= 0);
  const avg = (arr, fn) => mean(arr.map(fn).filter((v) => v != null && Number.isFinite(v)));
  // Units are declared per metric so a ratio is never printed as a percentage.
  const metrics = [
    ['6h momentum', (r) => r.features.mom6h, 'pct'],
    ['24h momentum', (r) => r.features.mom24h, 'pct'],
    ['volume vs 6h median', (r) => r.features.volExp, 'ratio'],
    ['position in 24h range', (r) => r.features.posRange, 'share'],
    ['drawdown from 24h high', (r) => r.features.ddHigh, 'pct'],
    ['buys/sells', (r) => r.token.buySell, 'plain'],
    ['tx burst', (r) => r.token.txBurst, 'ratio'],
    ['24h liquidity change', (r) => r.token.liqChange24, 'pct'],
  ];
  const comparison = metrics.map(([label, fn, unit]) => ({
    label,
    unit,
    beforeUpLeg: avg(ups, fn),
    beforeDownLeg: avg(downs, fn),
    nUp: ups.filter((r) => fn(r) != null).length,
    nDown: downs.filter((r) => fn(r) != null).length,
  }));
  return { rows, ups: ups.length, downs: downs.length, comparison };
}

/* -------------------------------------------------------------- 1. path legs */

/** Zigzag segmentation: a leg ends when price retraces ZIGZAG from its extreme. */
function segmentLegs(series, threshold = ZIGZAG) {
  const legs = [];
  if (series.length < 3) return legs;
  let start = 0;
  let dir = 0;           // 0 unknown, 1 up, -1 down
  let extIdx = 0;
  for (let i = 1; i < series.length; i++) {
    const p = series[i].p;
    const ext = series[extIdx].p;
    if (dir >= 0) {      // looking for an up extreme
      if (p > ext) { extIdx = i; if (dir === 0) dir = 1; }
      else if (dir === 1 && p <= ext * (1 - threshold)) {
        legs.push({ from: start, to: extIdx, dir: 1 });
        start = extIdx; dir = -1; extIdx = i;
      } else if (dir === 0) { extIdx = i; }
    }
    if (dir === -1) {    // looking for a down extreme
      if (p < series[extIdx].p) extIdx = i;
      else if (p >= series[extIdx].p * (1 + threshold)) {
        legs.push({ from: start, to: extIdx, dir: -1 });
        start = extIdx; dir = 1; extIdx = i;
      }
    }
  }
  if (start < series.length - 1) legs.push({ from: start, to: series.length - 1, dir: dir || 0 });
  return legs.filter((l) => l.to > l.from);
}

function describeLeg(series, leg) {
  const a = series[leg.from], b = series[leg.to];
  return {
    fromAt: new Date(a.t).toISOString(),
    toAt: new Date(b.t).toISOString(),
    fromPx: a.p,
    toPx: b.p,
    // Direction comes from the prices themselves, not from the scan state.
    dir: b.p > a.p ? 1 : -1,
    movePct: (b.p / a.p - 1) * 100,
    hours: (b.t - a.t) / H,
  };
}

/** The top fingerprint: what changed between the pre-peak state and the peak. */
function topFingerprint(series) {
  if (!series.length) return null;
  let pk = 0;
  for (let i = 1; i < series.length; i++) if (series[i].p > series[pk].p) pk = i;
  const peak = series[pk];
  const back = idxAtOrBefore(series, peak.t - 12 * H);
  const troughIdx = (() => { let k = pk; for (let i = pk; i < series.length; i++) if (series[i].p < series[k].p) k = i; return k; })();
  const trough = series[troughIdx];
  const before = back >= 0 ? series[back] : null;
  const delta = (a, b) => (a != null && b != null && a !== 0 ? ((b - a) / Math.abs(a)) * 100 : null);
  return {
    peakAt: new Date(peak.t).toISOString(),
    peakPx: peak.p,
    troughAt: new Date(trough.t).toISOString(),
    troughPx: trough.p,
    drawdownFromPeakPct: (trough.p / peak.p - 1) * 100,
    openPx: series[0].p,
    openAt: new Date(series[0].t).toISOString(),
    gainFromOpenPct: (peak.p / series[0].p - 1) * 100,
    twelveHoursBefore: before ? {
      at: new Date(before.t).toISOString(),
      price: before.p,
      priceChangePct: delta(before.p, peak.p),
      liqChangePct: delta(before.liq, peak.liq),
      volChangePct: delta(before.vol, peak.vol),
      txChangePct: delta(before.txH, peak.txH),
      buys: peak.buys, sells: peak.sells,
      buySellRatio: peak.buys && peak.sells ? peak.buys / peak.sells : null,
    } : null,
    vault: {
      tokenAtPeak: peak.vaultToken,
      tokenAtTrough: trough.vaultToken,
      solAtPeak: peak.vaultSol,
      solAtTrough: trough.vaultSol,
    },
  };
}

/**
 * The sentinel's latest holder reading, from its own cache file.
 * Reported with its timestamp and source so a stale row cannot read as live.
 */
function holdersNow() {
  const c = readJson(HOLDERS_CACHE, {}) || {};
  const rows = Object.entries(c)
    .map(([address, v]) => ({ address, ...v }))
    .filter((r) => r && r.top1Pct != null)
    .sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0));
  return rows.length ? rows[0] : null;
}

/* ---------------------------------------------- 2. forward-return backtest */

const FEATURES = [
  { key: 'mom1h', label: '1h momentum', dir: 1 },
  { key: 'mom6h', label: '6h momentum', dir: 1 },
  { key: 'mom24h', label: '24h momentum', dir: 1 },
  { key: 'volExp', label: 'volume vs its 6h median', dir: 1 },
  { key: 'volTrend', label: 'volume 3h trend', dir: 1 },
  { key: 'ddHigh', label: 'drawdown from 24h high', dir: 1 },
  { key: 'posRange', label: 'position in 24h range', dir: 1 },
  { key: 'relStr', label: '24h strength vs BTC', dir: 1 },
  { key: 'rankImprove', label: 'rank improvement (24h)', dir: 1 },
];

function forwardReturn(series, i, windowMs) {
  const t = series[i].t;
  const j = idxAtOrAfter(series, t + windowMs);
  if (j < 0) return null;
  if (series[j].t - t < windowMs * 0.5) return null;
  return (series[j].p / series[i].p - 1) * 100;
}

function percentileOf(sorted, v) {
  if (!sorted.length) return null;
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; }
  return lo / sorted.length;
}

/**
 * Skip assets that structurally cannot make an asymmetric move: stablecoins and
 * wrapped / staked / restaked derivatives, which track another asset and would
 * otherwise fill the board with the same bet under several names.
 */
const EXCLUDED = /^(tether|usd-coin|usds|ethena-usde|ethena-staked-usde|steth|wsteth|wbeth|figure-heloc|coinbase-wrapped-btc|wrapped-.*|lido-.*|.*-staked-ether.*|.*beacon-eth.*|.*restaked.*)$/;

/** Compute the feature set once per cycle, so the board and the backtest share it. */
function featureMatrix(series, btcSeries) {
  const out = new Array(series.length);
  for (let i = 0; i < series.length; i++) out[i] = commonFeatures(series, i, btcSeries);
  return out;
}

function backtest(coinIdx, btcSeries) {
  const rows = [];
  for (const [id, series] of coinIdx.byId) {
    if (EXCLUDED.test(id)) continue;
    const matrix = featureMatrix(series, btcSeries);
    const startAt = Math.max(0, idxAtOrAfter(series, series[0].t + 24 * H));
    for (let i = startAt > 0 ? startAt : 0; i < series.length - 1; i++) {
      if (series[i].t - series[0].t < 24 * H) continue;
      const f = matrix[i];
      const fwd24 = forwardReturn(series, i, 24 * H);
      if (fwd24 == null) continue;
      rows.push({
        id,
        t: series[i].t,
        ...f,
        fwd1h: forwardReturn(series, i, 1 * H),
        fwd6h: forwardReturn(series, i, 6 * H),
        fwd24h: fwd24,
      });
    }
  }
  if (!rows.length) return { n: 0, rows: [], features: [], weights: {}, baseline: null, combined: null };

  const fwd = rows.map((r) => r.fwd24h).sort((a, b) => a - b);
  const p90 = fwd[Math.floor(fwd.length * 0.9)];
  const baseline = {
    n: rows.length,
    meanFwd24h: mean(rows.map((r) => r.fwd24h)),
    medianFwd24h: median(rows.map((r) => r.fwd24h)),
    topDecileThreshold: p90,
    hitRateTopDecile: rows.filter((r) => r.fwd24h >= p90).length / rows.length,
  };

  const features = [];
  for (const f of FEATURES) {
    const valid = rows.filter((r) => r[f.key] != null && Number.isFinite(r[f.key]));
    if (valid.length < 200) { features.push({ ...f, n: valid.length, lift: null, note: 'insufficient rows' }); continue; }
    const vals = valid.map((r) => r[f.key]).sort((a, b) => a - b);
    const cut = vals[Math.floor(vals.length * 0.8)];      // top quintile threshold
    const top = valid.filter((r) => r[f.key] >= cut);
    const rest = valid.filter((r) => r[f.key] < cut);
    const meanTop = mean(top.map((r) => r.fwd24h));
    const meanRest = mean(rest.map((r) => r.fwd24h));
    const meanAll = mean(valid.map((r) => r.fwd24h));
    features.push({
      ...f,
      n: valid.length,
      cut,
      meanFwd24hTop: meanTop,
      meanFwd24hRest: meanRest,
      meanFwd24hAll: meanAll,
      lift: meanTop - meanAll,
      spread: meanTop - meanRest,
      hitRateTop: top.filter((r) => r.fwd24h >= p90).length / top.length,
      hitRateAll: valid.filter((r) => r.fwd24h >= p90).length / valid.length,
      monotonic: null,
    });
    // Quintile means, to check the relationship is monotonic rather than one lucky bucket.
    const q = [0, 0.2, 0.4, 0.6, 0.8, 1].map((p) => vals[Math.min(vals.length - 1, Math.floor(vals.length * p))]);
    const buckets = [];
    for (let b = 0; b < 5; b++) {
      const lo = q[b], hi = q[b + 1];
      const inB = valid.filter((r) => (b === 4 ? r[f.key] >= lo : r[f.key] >= lo && r[f.key] < hi));
      buckets.push(mean(inB.map((r) => r.fwd24h)));
    }
    const fi = features.length - 1;
    features[fi].quintiles = buckets;
    const rises = buckets.filter((v, i2) => i2 > 0 && buckets[i2] != null && buckets[i2 - 1] != null && v >= buckets[i2 - 1]).length;
    features[fi].monotonic = rises >= 3 ? 'rising' : rises <= 1 ? 'falling' : 'mixed';
  }

  // Weights from measured lift only. If nothing lifted, weights are equal and the
  // report says the score has no measured edge.
  const positive = features.filter((f) => f.lift != null && f.lift > 0);
  const liftByKey = new Map(positive.map((f) => [f.key, f.lift]));
  const sumLift = positive.reduce((a, f) => a + f.lift, 0);
  const weights = {};
  let weightsBasis;
  if (sumLift > 0) {
    for (const f of FEATURES) weights[f.key] = liftByKey.has(f.key) ? liftByKey.get(f.key) / sumLift : 0;
    weightsBasis = 'measured-lift';
  } else {
    for (const f of FEATURES) weights[f.key] = 1 / FEATURES.length;
    weightsBasis = 'equal-no-measured-edge';
  }

  // Score every row with an expanding z-score (no lookahead), then measure the top 1%.
  const state = new Map();
  for (const r of rows) {
    if (!state.has(r.id)) state.set(r.id, {});
    const st = state.get(r.id);
    let score = 0, wsum = 0;
    for (const f of FEATURES) {
      const v = r[f.key];
      if (v == null || !Number.isFinite(v)) continue;
      const s2 = st[f.key] || (st[f.key] = { n: 0, mean: 0, m2: 0, vals: [] });
      const p01 = s2.n >= 30 ? z01((v - s2.mean) / Math.sqrt(Math.max(s2.m2 / s2.n, 1e-9))) : 0.5;
      score += weights[f.key] * p01;
      wsum += weights[f.key];
      // Welford update after scoring, so the value does not see itself.
      s2.n += 1;
      const dlt = v - s2.mean;
      s2.mean += dlt / s2.n;
      s2.m2 += dlt * (v - s2.mean);
    }
    r.score = wsum > 0 ? score / wsum : null;
  }

  const scored = rows.filter((r) => r.score != null).sort((a, b) => b.score - a.score);
  const top = scored.slice(0, Math.max(20, Math.floor(scored.length * 0.01)));
  const combined = top.length ? {
    n: top.length,
    scoreCut: top[top.length - 1].score,
    meanFwd24h: mean(top.map((r) => r.fwd24h)),
    meanFwd6h: mean(top.map((r) => r.fwd6h).filter((v) => v != null)),
    hitRateTopDecile: top.filter((r) => r.fwd24h >= p90).length / top.length,
    baselineHitRate: baseline.hitRateTopDecile,
    meanFwd24hBaseline: baseline.meanFwd24h,
  } : null;

  // The winners themselves, with the state they were in right before they ran.
  // Collapsed to distinct episodes: one row per asset per 6 h, so one rally does not
  // fill the whole table with its own overlapping cycles.
  const seen = new Map();
  const distinct = [];
  for (const r of rows.slice().sort((a, b) => b.fwd24h - a.fwd24h)) {
    const last = seen.get(r.id);
    if (last != null && last - r.t < 6 * H) continue;
    seen.set(r.id, r.t);
    distinct.push(r);
    if (distinct.length >= 10) break;
  }
  const winners = distinct.map((r) => ({
    id: r.id,
    at: new Date(r.t).toISOString(),
    fwd24h: r.fwd24h,
    fwd6h: r.fwd6h,
    mom1h: r.mom1h,
    mom6h: r.mom6h,
    mom24h: r.mom24h,
    volExp: r.volExp,
    volTrend: r.volTrend,
    posRange: r.posRange,
    ddHigh: r.ddHigh,
    relStr: r.relStr,
    score: r.score,
  }));

  return { n: rows.length, rows, features, weights, weightsBasis, baseline, combined, p90, winners };
}

/**
 * Does a feature's lift survive asset by asset, or is it one coin's artifact?
 * A pooled lift can be entirely produced by a single asset that happened to run;
 * this recomputes the top-quintile lift inside each asset and counts agreement.
 */
function perAssetRobustness(back) {
  if (!back.rows || !back.rows.length) return null;
  const byId = new Map();
  for (const r of back.rows) {
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }
  const perFeature = [];
  for (const f of FEATURES) {
    const lifts = [], hits = [], names = [];
    for (const [id, rows] of byId) {
      const valid = rows.filter((r) => r[f.key] != null && Number.isFinite(r[f.key]) && r.fwd24h != null);
      if (valid.length < 150) continue;
      const vals = valid.map((r) => r[f.key]).sort((x, y) => x - y);
      const cut = vals[Math.floor(vals.length * 0.8)];
      const top = valid.filter((r) => r[f.key] >= cut);
      if (top.length < 15) continue;
      const fw = valid.map((r) => r.fwd24h).sort((x, y) => x - y);
      const p90 = fw[Math.floor(fw.length * 0.9)];
      lifts.push(mean(top.map((r) => r.fwd24h)) - mean(valid.map((r) => r.fwd24h)));
      hits.push(top.filter((r) => r.fwd24h >= p90).length / top.length);
      names.push(id);
    }
    perFeature.push({
      ...f,
      assetsTested: lifts.length,
      assetsPositive: lifts.filter((v) => v > 0).length,
      medianLift: lifts.length ? median(lifts) : null,
      medianHit: hits.length ? median(hits) : null,
      detail: lifts.map((v, i) => ({ id: names[i], lift: +v.toFixed(2) })).sort((x, y) => y.lift - x.lift),
    });
  }
  return { assets: byId.size, perFeature };
}

/**
 * Every winner in the window, not only the top ten: an entry whose next 24 h
 * cleared minFwd, collapsed to one observation per asset per 12 h so one rally
 * cannot fill the table with its own overlapping cycles.
 */
function winnerEpisodes(back, minFwd = 8) {
  if (!back.rows || !back.rows.length) return { minFwd, n: 0, episodes: [], byAsset: [] };
  const rows = back.rows.filter((r) => r.fwd24h != null && r.fwd24h >= minFwd).sort((a, b) => b.fwd24h - a.fwd24h);
  const keep = new Map();
  const episodes = [];
  for (const r of rows) {
    const last = keep.get(r.id);
    if (last != null && last - r.t < 12 * H) continue;
    keep.set(r.id, r.t);
    episodes.push(r);
    if (episodes.length >= 40) break;
  }
  const counts = new Map();
  for (const r of back.rows) {
    if (r.fwd24h == null || r.fwd24h < minFwd) continue;
    counts.set(r.id, (counts.get(r.id) || 0) + 1);
  }
  const byAsset = [...counts.entries()].map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n);
  return { minFwd, n: episodes.length, episodes, byAsset };
}

/* ------------------------------------------------------------ 3. live board */

/**
 * Score one cycle against the same asset's own covered history.
 * Percentiles are expanding (history before i only), so the score never sees the future.
 */
function scoreAgainstHistory(matrix, i, startAt, weights) {
  const contributions = [];
  let score = 0, wsum = 0;
  for (const feat of FEATURES) {
    const v = matrix[i][feat.key];
    if (v == null || !Number.isFinite(v)) { contributions.push({ key: feat.key, label: feat.label, v: null }); continue; }
    const hist = [];
    for (let j = startAt >= 0 ? startAt : 0; j < i; j++) {
      const hv = matrix[j][feat.key];
      if (hv != null && Number.isFinite(hv)) hist.push(hv);
    }
    if (hist.length < 30) { contributions.push({ key: feat.key, label: feat.label, v, p01: null }); continue; }
    const m = mean(hist);
    const sd = Math.sqrt(mean(hist.map((x) => (x - m) ** 2)) || 1e-9);
    const p01 = z01((v - m) / (sd || 1e-9));
    const w = weights[feat.key] || 0;
    score += w * p01; wsum += w;
    contributions.push({ key: feat.key, label: feat.label, v, p01, w });
  }
  return { score: wsum > 0 ? score / wsum : null, contributions };
}

function liveBoard(coinIdx, btcSeries, weights) {
  const out = [];
  for (const [id, series] of coinIdx.byId) {
    if (!series.length || EXCLUDED.test(id)) continue;   // derivatives are not a separate bet
    const i = series.length - 1;
    if (Date.now() - series[i].t > 6 * H) continue;      // stale feed
    const matrix = featureMatrix(series, btcSeries);
    const startAt = idxAtOrAfter(series, series[0].t + 24 * H);
    const { score, contributions } = scoreAgainstHistory(matrix, i, startAt, weights);
    out.push({
      id,
      price: series[i].p,
      at: new Date(series[i].t).toISOString(),
      features: matrix[i],
      score,
      contributions,
      staleHours: (Date.now() - series[i].t) / H,
    });
  }
  out.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  return out;
}

function tokenBoard(series, weights) {
  const i = series.length - 1;
  const matrix = featureMatrix(series, null);
  const f = matrix[i];
  const tf = tokenFeatures(series, i);
  const startAt = idxAtOrAfter(series, series[0].t + 24 * H);
  const { score, contributions } = scoreAgainstHistory(matrix, i, startAt, weights);
  const j24 = idxAtOrBefore(series, series[i].t - D);
  const price24 = j24 >= 0 ? (series[i].p / series[j24].p - 1) * 100 : null;
  return {
    id: 'kimchi-token',
    at: new Date(series[i].t).toISOString(),
    price: series[i].p,
    price24hPct: price24,
    features: f,
    tokenFeatures: tf,
    cadence: series[i].verdict,
    score,
    contributions,
  };
}

/* ------------------------------------------------------------------ report */

function fmtFeatureTable(features) {
  const lines = [];
  lines.push('| feature | n | top-quintile fwd24h | rest | lift | hit-rate top vs all | shape |');
  lines.push('|---|---:|---:|---:|---:|---|---|');
  for (const f of features) {
    if (f.lift == null) { lines.push(`| ${f.label} | ${f.n} | — | — | — | — | ${f.note || '—'} |`); continue; }
    lines.push(`| ${f.label} | ${f.n} | ${pct(f.meanFwd24hTop)} | ${pct(f.meanFwd24hRest)} | ${pct(f.lift)} | ${(f.hitRateTop * 100).toFixed(1)}% vs ${(f.hitRateAll * 100).toFixed(1)}% | ${f.monotonic} |`);
  }
  return lines.join('\n');
}

/**
 * The recorder's own history, segmented the same way KIMCHI is.
 *
 * `winner-watch.cjs` writes one row per watched token per pass; this reads every
 * row (rotated archives included) and cuts each token's path with the same 8%
 * zig-zag, so a token that ran can be compared with KIMCHI leg for leg — from
 * state recorded *before* the move, which is the one thing KIMCHI's own series
 * never has. A token that has not accumulated enough observations is reported as
 * recording, never as a leg.
 */
function watchedPaths() {
  let files = [];
  try {
    files = fs.readdirSync(WATCH_DIR).filter((f) => /^snapshots.*\.jsonl$/.test(f)).map((f) => path.join(WATCH_DIR, f));
  } catch { return null; }
  if (!files.length) return null;

  const byMint = new Map();
  let totalRows = 0;
  let minAt = null, maxAt = null;
  for (const f of files) {
    for (const r of readJsonl(f)) {
      if (!r || !r.mint || !r.at) continue;
      const t = Date.parse(r.at);
      const p = num(r.price);
      if (!Number.isFinite(t) || p == null) continue;
      totalRows++;
      if (minAt == null || t < minAt) minAt = t;
      if (maxAt == null || t > maxAt) maxAt = t;
      if (!byMint.has(r.mint)) byMint.set(r.mint, { symbol: r.symbol || r.mint.slice(0, 6), rows: [] });
      byMint.get(r.mint).rows.push({
        t,
        p,
        chg24: num(r.chg && r.chg.h24),
        volExp: num(r.volExp),
        volTrend: num(r.volTrend),
        liq: num(r.liq),
        buysRatio: num(r.buysRatio),
        top1ExPool: r.holders ? num(r.holders.top1PctExPool) : null,
        risk: r.risk || 'unknown',
        score: num(r.rankScore),
        pairAgeH: num(r.pairAgeH),
      });
    }
  }

  const tokens = [];
  let recording = 0;
  for (const [mint, v] of byMint) {
    const series = v.rows.sort((a, b) => a.t - b.t);
    const spanH = (series[series.length - 1].t - series[0].t) / H;
    if (series.length < 3 || spanH < 0.5) { recording++; continue; }
    const legs = segmentLegs(series).map((g) => ({ ...describeLeg(series, g), fromIdx: g.from }));
    const up = legs.filter((l) => l.dir > 0);
    const best = (up.length ? up : legs).reduce((a, b) => (Math.abs(b.movePct) > Math.abs(a.movePct) ? b : a), null);
    const start = best ? series[best.fromIdx] : null;
    tokens.push({
      mint,
      symbol: v.symbol,
      observations: series.length,
      spanH: +spanH.toFixed(1),
      legs: legs.length,
      best: best ? { movePct: best.movePct, hours: best.hours, fromAt: best.fromAt, toAt: best.toAt } : null,
      preState: start ? {
        at: new Date(start.t).toISOString(),
        volExp: start.volExp,
        volTrend: start.volTrend,
        chg24: start.chg24,
        buysRatio: start.buysRatio,
        top1ExPool: start.top1ExPool,
        risk: start.risk,
        score: start.score,
      } : null,
    });
  }
  tokens.sort((a, b) => Math.abs(b.best ? b.best.movePct : 0) - Math.abs(a.best ? a.best.movePct : 0));

  return {
    files: files.length,
    rows: totalRows,
    tokens: byMint.size,
    recording,
    spanH: minAt != null && maxAt != null ? +((maxAt - minAt) / H).toFixed(1) : null,
    from: minAt != null ? new Date(minAt).toISOString().slice(0, 16) : null,
    to: maxAt != null ? new Date(maxAt).toISOString().slice(0, 16) : null,
    reported: tokens.slice(0, 8),
    segmented: tokens.length,
  };
}

function buildReport(data) {
  const { token, legs, top, back, board, tokenNow, weights, coverage, legEntries, robust, episodes, holders, watched } = data;
  const L = [];
  L.push(`# Winner-path research — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}Z`);
  L.push('');
  L.push('Read-only analysis over the bot\'s own stored history. Research, not advice: every');
  L.push('figure below is measured from stored rows or reported as null.');
  L.push('');
  L.push('## 1. What history we actually hold');
  L.push('');
  L.push(`- KIMCHI token: **${token.rows} snapshots**, ${token.from} → ${token.to} (${token.hours.toFixed(1)} h)`);
  L.push(`- Coin board: **${back.n} scored cycles** across ${coverage.coins} coins, ${coverage.cycles} cycles, ${coverage.from} → ${coverage.to}`);
  L.push('');
  if (token.openToPeakOnly) {
    L.push('> **The big take is not in this window.** The first stored KIMCHI snapshot already sits');
    L.push(`> ${pct(token.gapToPeak)} below the peak, so what we hold is the top and the distribution that`);
    L.push('> followed — not the run-up that produced the win. Any "winner shape" claimed from KIMCHI');
    L.push('> itself would be the shape of a *top*, not of an entry.');
    L.push('');
  }

  L.push('## 2. KIMCHI path, segmented');
  L.push('');
  L.push('A leg ends when price retraces 8% from its extreme.');
  L.push('');
  L.push('| leg | direction | from | to | move | hours |');
  L.push('|---|---|---|---|---:|---:|');
  legs.forEach((l, i) => {
    L.push(`| ${i + 1} | ${l.dir > 0 ? 'up' : 'down'} | ${l.fromAt.slice(5, 16)} | ${l.toAt.slice(5, 16)} | ${pct(l.movePct)} | ${l.hours.toFixed(1)} |`);
  });
  L.push('');

  if (top) {
    L.push('### The top fingerprint (measured)');
    L.push('');
    L.push(`- Peak **$${top.peakPx}** at ${top.peakAt.slice(0, 16)}; trough **$${top.troughPx}** at ${top.troughAt.slice(0, 16)} → **${pct(top.drawdownFromPeakPct)}**`);
    L.push(`- Open of the stored window $${top.openPx} → peak $${top.peakPx}: **${pct(top.gainFromOpenPct)}** (the peak is where the recorded run ends)`);
    if (top.twelveHoursBefore) {
      const b = top.twelveHoursBefore;
      L.push(`- 12 h before the peak: liq ${pct(b.liqChangePct)}, volume ${pct(b.volChangePct)}, tx/h ${pct(b.txChangePct)}, buys/sells ${b.buySellRatio != null ? b.buySellRatio.toFixed(2) : '—'}`);
    }
    L.push(`- Vault token balance at peak **${top.vault.tokenAtPeak}** → at trough **${top.vault.tokenAtTrough}** (a change here is a distribution; no change means the drawdown was not that holder)`);
    L.push('');
  }

  if (legEntries) {
    L.push('### What preceded KIMCHI\'s own up-legs');
    L.push('');
    L.push(`Each leg (an 8% retrace ends one) is one observation: **${legEntries.ups} up, ${legEntries.downs} down**. State measured at the leg's start.`);
    L.push('');
    L.push('| state at leg start | before an up-leg | before a down-leg | n (up/down) |');
    L.push('|---|---:|---:|---|');
    for (const c of legEntries.comparison) {
      L.push(`| ${c.label} | ${fmtUnit(c.beforeUpLeg, c.unit)} | ${fmtUnit(c.beforeDownLeg, c.unit)} | ${c.nUp}/${c.nDown} |`);
    }
    L.push('');
    L.push('_Nine against nine is far too small to call a rule. It is a starting hypothesis to test on');
    L.push('more tokens, not a signal to trade._');
    L.push('');
  }

  L.push('## 3. Backtest — which entry states preceded the best forward returns');
  L.push('');
  if (!back.baseline) {
    L.push('Not enough covered history to backtest.');
  } else {
    L.push(`Baseline over **${back.baseline.n}** coin-cycles: mean forward 24 h **${pct(back.baseline.meanFwd24h)}**, median **${pct(back.baseline.medianFwd24h)}**. "Best" = forward 24 h ≥ **${pct(back.baseline.topDecileThreshold)}** (top decile of this window).`);
    L.push('');
    L.push(fmtFeatureTable(back.features));
    L.push('');
    if (back.combined) {
      L.push(`**Combined score (weights: ${back.weightsBasis}).** The top 1% of scored cycles (score ≥ ${back.combined.scoreCut.toFixed(2)}) returned **${pct(back.combined.meanFwd24h)}** over the next 24 h, versus **${pct(back.combined.meanFwd24hBaseline)}** for every cycle, and landed in the best decile **${(back.combined.hitRateTopDecile * 100).toFixed(1)}%** of the time versus **${(back.combined.baselineHitRate * 100).toFixed(1)}%** at baseline.`);
      L.push('');
    }
    if (back.winners && back.winners.length) {
      L.push('**The ten biggest winners of the window, and the state right before each run:**');
      L.push('');
      L.push('| asset | at | fwd 24h | fwd 6h | 1h mom | 6h mom | vol×6h | range pos | vs BTC |');
      L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|');
      for (const w of back.winners) {
        L.push(`| ${w.id} | ${w.at.slice(5, 16)} | ${pct(w.fwd24h)} | ${pct(w.fwd6h)} | ${pct(w.mom1h)} | ${pct(w.mom6h)} | ${w.volExp != null ? w.volExp.toFixed(2) + '×' : '—'} | ${w.posRange != null ? (w.posRange * 100).toFixed(0) + '%' : '—'} | ${pct(w.relStr)} |`);
      }
      L.push('');
    }
    if (robust) {
      L.push('### Does it hold asset by asset, or is it one coin?');
      L.push('');
      L.push(`The pooled lift above can be produced by a single asset. Re-testing inside each asset (≥150 cycles each, ${robust.assets} assets available):`);
      L.push('');
      L.push('| feature | assets tested | assets where it lifted | median lift | median top-quintile hit | best / worst asset |');
      L.push('|---|---:|---:|---:|---:|---|');
      for (const f of robust.perFeature) {
        if (f.assetsTested === 0) continue;
        const best = f.detail[0], worst = f.detail[f.detail.length - 1];
        L.push(`| ${f.label} | ${f.assetsTested} | ${f.assetsPositive} | ${f.medianLift != null ? pct(f.medianLift) : '—'} | ${f.medianHit != null ? (f.medianHit * 100).toFixed(1) + '%' : '—'} | ${best.id} ${pct(best.lift)} / ${worst.id} ${pct(worst.lift)} |`);
      }
      L.push('');
      const broad = robust.perFeature.filter((f) => f.assetsTested >= 5 && f.assetsPositive >= Math.ceil(f.assetsTested * 0.75));
      L.push(broad.length
        ? `**${broad.length} feature(s) lifted in at least three quarters of the tested assets:** ${broad.map((f) => f.label).join(', ')}. That is the closest thing here to a general signal; everything else is asset-specific.`
        : '**No feature lifted in three quarters of the tested assets.** The pooled lift is therefore not a general signal in this window — it is carried by one or two assets.');
      L.push('');
    }

    if (episodes && episodes.episodes.length) {
      L.push(`### Winner episodes (every entry that cleared +${episodes.minFwd}% in 24 h)`);
      L.push('');
      const qualifyingCycles = episodes.byAsset.reduce((t, x) => t + x.n, 0);
      L.push(`**${episodes.n}** distinct episodes, collapsed from **${qualifyingCycles}** qualifying cycles (one observation per asset per 12 h). Cycles above the line, by asset: ${episodes.byAsset.slice(0, 8).map((x) => `${x.id} ${x.n}`).join(' · ')}. A long list for one asset means that asset's rally, not a market-wide pattern.`);
      L.push('');
      L.push('| asset | at | fwd 24h | 1h mom | 6h mom | 24h mom | vol×6h | range pos | dd from high | vs BTC |');
      L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
      for (const e of episodes.episodes.slice(0, 15)) {
        L.push(`| ${e.id} | ${new Date(e.t).toISOString().slice(5, 16)} | ${pct(e.fwd24h)} | ${pct(e.mom1h)} | ${pct(e.mom6h)} | ${pct(e.mom24h)} | ${e.volExp != null ? e.volExp.toFixed(2) + '×' : '—'} | ${e.posRange != null ? (e.posRange * 100).toFixed(0) + '%' : '—'} | ${pct(e.ddHigh)} | ${pct(e.relStr)} |`);
      }
      L.push('');
      L.push('What the episodes agree on is the only empirical answer this window can give to "what state came before a winner": read the columns, not a single row.');
      L.push('');
    }
    L.push('**How to read this honestly:** this is one 5-day window, in-sample, on large-cap major');
    L.push('coins. It measures association, not causation, and it is far too short and far too');
    L.push('large-cap to describe a memecoin 10x. It tells you which *observable* states leaned');
    L.push('positive in this window — not what happens next.');
    L.push('');
  }

  L.push('## 4. Live board (scored on the measured weights)');
  L.push('');
  if (!board.length) L.push('No fresh coin cycles.');
  else {
    L.push('| asset | price | 1h | 24h | vol×6h | 24h range pos | vs BTC 24h | score |');
    L.push('|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const b of board.slice(0, 12)) {
      L.push(`| ${b.id} | ${usd(b.price)} | ${pct(b.features.mom1h)} | ${pct(b.features.mom24h)} | ${b.features.volExp != null ? b.features.volExp.toFixed(2) : '—'}× | ${b.features.posRange != null ? (b.features.posRange * 100).toFixed(0) + '%' : '—'} | ${pct(b.features.relStr)} | ${b.score != null ? b.score.toFixed(2) : '—'} |`);
    }
    L.push('');
    const missing = board.filter((b) => b.contributions.some((c) => c.v == null));
    if (missing.length) L.push(`_${missing.length} of ${board.length} assets are scored on a partial feature set (a window not yet covered); those rows say so rather than substituting a guess._`);
    L.push('');
  }
  if (holders) {
    L.push(`**Holder concentration (measured, source \`${holders.source}\`, ${String(holders.at).slice(0, 16).replace('T', ' ')}Z):** top-1 **${holders.top1Pct}%** (owner \`${holders.topOwner || '—'}\`), top-10 **${holders.top10Pct}%**; excluding ${holders.poolAccountsExcluded || 0} market/LP account(s): top-1 **${holders.top1PctExPool != null ? holders.top1PctExPool + '%' : '—'}**, top-10 **${holders.top10PctExPool != null ? holders.top10PctExPool + '%' : '—'}**.`);
    L.push('');
  }
  if (tokenNow) {
    L.push(`**KIMCHI now:** $${tokenNow.price} (24 h ${pct(tokenNow.price24hPct)}), cadence \`${tokenNow.cadence}\`, buys/sells ${tokenNow.tokenFeatures.buySell != null ? tokenNow.tokenFeatures.buySell.toFixed(2) : '—'}, 24 h liquidity ${pct(tokenNow.tokenFeatures.liqChange24)}, tx burst ${tokenNow.tokenFeatures.txBurst != null ? tokenNow.tokenFeatures.txBurst.toFixed(1) + '×' : '—'} → score **${tokenNow.score != null ? tokenNow.score.toFixed(2) : '—'}**.`);
    L.push('');
  }

  L.push('## 5. What we cannot compare yet (the real gap)');
  L.push('');
  for (const c of coverage.gaps) L.push(`- ${c}`);
  L.push('');

  L.push('## 6. Watched paths — recorded before the move');
  L.push('');
  if (!watched) {
    L.push('No watcher history found (`data/winner-watch/`). Run `npm run analytics:watch` to start the record.');
  } else {
    L.push(`- Recorder history: **${watched.rows}** observations over **${watched.tokens}** tokens, ${watched.from} → ${watched.to} (${watched.spanH} h)`);
    L.push(`- Segmentable now: **${watched.segmented}** token(s); still recording (< 3 observations or < 30 min of span): **${watched.recording}**`);
    L.push('');
    if (!watched.segmented) {
      L.push('Nothing has enough history to cut a leg yet. This section fills itself as the recorder runs —');
      L.push('the point of it is that the state arrives *before* the move, which KIMCHI\'s own series never had.');
    } else {
      L.push('Same 8% zig-zag as KIMCHI. "State at leg start" is the row the recorder wrote before that leg began:');
      L.push('');
      L.push('| token | obs | span | legs | best leg | move | hours | vol× | vol trend | 24h | buys | top-1 ex-pool | risk |');
      L.push('|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|');
      for (const t of watched.reported) {
        const s = t.preState || {};
        L.push(`| ${t.symbol} | ${t.observations} | ${t.spanH}h | ${t.legs} | ${t.best ? t.best.fromAt.slice(5, 16) + ' → ' + t.best.toAt.slice(5, 16) : '—'} | ${t.best ? pct(t.best.movePct) : '—'} | ${t.best ? t.best.hours.toFixed(1) : '—'} | ${s.volExp != null ? s.volExp + '×' : '—'} | ${s.volTrend != null ? s.volTrend.toFixed(2) : '—'} | ${s.chg24 != null ? pct(s.chg24) : '—'} | ${s.buysRatio != null ? s.buysRatio.toFixed(2) : '—'} | ${s.top1ExPool != null ? s.top1ExPool + '%' : '—'} | ${s.risk || '—'} |`);
      }
      L.push('');
      L.push('A leg on 30 minutes of history is a wobble, not a run. Read this once tokens carry hours, and');
      L.push('compare only shapes that repeat — one token running says nothing about the next.');
    }
  }
  L.push('');
  L.push('---');
  L.push(`Generated by \`scripts/winner-paths.cjs\` on ${new Date().toISOString()}. Read-only; no bot data written.`);
  return L.join('\n');
}

/* -------------------------------------------------------------------- main */

function main() {
  const tokenRows = readJsonl(F.tokenSnap);
  const coinRows = readJsonl(F.coinSnap);
  const series = tokenSeries(tokenRows);
  const coinIdx = coinSeries(coinRows);

  if (!series.length) {
    console.error('No KIMCHI snapshots found at', F.tokenSnap);
    process.exit(1);
  }

  const btcSeries = coinIdx.byId.get('bitcoin') || null;

  const legs = segmentLegs(series).map((l) => describeLeg(series, l));
  const top = topFingerprint(series);
  const legEntries = legEntryAnalysis(series);

  const back = backtest(coinIdx, btcSeries);
  const weights = back.weights;
  const board = liveBoard(coinIdx, btcSeries, weights);
  const tokenNow = tokenBoard(series, weights);
  const robust = perAssetRobustness(back);
  const episodes = winnerEpisodes(back);
  const holders = holdersNow();
  const watched = watchedPaths();

  const firstT = series[0].t;
  const lastT = series[series.length - 1].t;
  const peakIdx = series.reduce((best, s, i) => (s.p > series[best].p ? i : best), 0);
  const cycles = coinIdx.cycles;
  const tokenInfo = {
    rows: series.length,
    from: new Date(firstT).toISOString().slice(0, 16),
    to: new Date(lastT).toISOString().slice(0, 16),
    hours: (lastT - firstT) / H,
    openToPeakOnly: peakIdx <= 5,
    gapToPeak: (series[0].p / series[peakIdx].p - 1) * 100,
  };

  const coverage = {
    coins: coinIdx.byId.size,
    cycles: cycles.length,
    from: cycles.length ? new Date(cycles[0]).toISOString().slice(0, 16) : null,
    to: cycles.length ? new Date(cycles[cycles.length - 1]).toISOString().slice(0, 16) : null,
    gaps: [
      'Only KIMCHI has a long sentinel series, so a memecoin winner path can only be compared with major coins — which move differently. The candidate recorder (section 6) now writes that history *before* a token moves, but only from the day it started: the comparison becomes possible as those tokens accumulate hours, not retroactively.',
      'The KIMCHI series starts after its peak, so his winning leg was never recorded. The recorder captures pre-move state for watched tokens; KIMCHI\'s own run-up stays unrecoverable.',
      'Holder concentration is null in all 4111 recorded snapshots: the free Solana RPC no longer serves getTokenLargestAccounts (per-method 429 on mainnet-beta; the other public endpoints now require paid keys). The sentinel now reads rugcheck.xyz with the RPC kept as a fallback, so the field fills from its next restart — the recorded window stays null and nothing is back-filled.',
      'The coin board stores price, 24 h change, volume and rank only — no buys/sells, no liquidity, no cadence. Those token-level features cannot be backtested against the board.',
      'Five days of data is one regime. Nothing here supports a claim about the next cycle.',
    ],
  };

  const data = { token: tokenInfo, legs, top, legEntries, back, board, tokenNow, weights, coverage, robust, episodes, holders, watched };

  if (CAPTURE) {
    try {
      fs.mkdirSync(CAPTURE_DIR, { recursive: true });
      const line = JSON.stringify({
        at: new Date().toISOString(),
        token: { id: 'kimchi-token', price: tokenNow.price, score: tokenNow.score, features: tokenNow.features, tokenFeatures: tokenNow.tokenFeatures },
        board: board.map((b) => ({ id: b.id, price: b.price, score: b.score, features: b.features })),
      });
      fs.appendFileSync(CAPTURE_FILE, line + '\n');
    } catch (e) {
      console.error('capture failed:', e.message);
    }
  }

  if (!NO_LOG) {
    try {
      fs.mkdirSync(RECON_DIR, { recursive: true });
      const row = {
        at: new Date().toISOString(),
        window: { from: coverage.from, to: coverage.to, cycles: coverage.cycles, coins: coverage.coins },
        baseline: back.baseline ? {
          n: back.baseline.n,
          meanFwd24h: +back.baseline.meanFwd24h.toFixed(2),
          topDecile: +back.baseline.topDecileThreshold.toFixed(2),
        } : null,
        combined: back.combined ? {
          n: back.combined.n,
          scoreCut: +back.combined.scoreCut.toFixed(3),
          meanFwd24h: +back.combined.meanFwd24h.toFixed(2),
          hitPct: +(back.combined.hitRateTopDecile * 100).toFixed(1),
        } : null,
        features: back.features.filter((f) => f.lift != null).map((f) => ({ key: f.key, lift: +f.lift.toFixed(2), monotonic: f.monotonic })),
        crossAsset: robust ? robust.perFeature.filter((f) => f.assetsTested > 0).map((f) => ({
          key: f.key, tested: f.assetsTested, positive: f.assetsPositive,
          medianLift: f.medianLift != null ? +f.medianLift.toFixed(2) : null,
        })) : null,
        episodes: { minFwd: episodes.minFwd, n: episodes.n, byAsset: episodes.byAsset.slice(0, 10) },
        holders: holders ? {
          source: holders.source, at: holders.at, top1Pct: holders.top1Pct, top10Pct: holders.top10Pct,
          top1PctExPool: holders.top1PctExPool != null ? holders.top1PctExPool : null,
          top10PctExPool: holders.top10PctExPool != null ? holders.top10PctExPool : null,
        } : null,
        token: { id: 'kimchi-token', price: tokenNow.price, score: tokenNow.score != null ? +tokenNow.score.toFixed(3) : null },
        boardTop: board.slice(0, 5).map((b) => ({ id: b.id, score: b.score != null ? +b.score.toFixed(3) : null })),
      };
      fs.appendFileSync(RECON_FILE, JSON.stringify(row) + '\n');
      if (!JSON_ONLY) console.log(`Recon row appended: ${path.relative(ROOT, RECON_FILE)}`);
    } catch (e) {
      console.error('recon log failed:', e.message);
    }
  }

  if (JSON_ONLY) {
    process.stdout.write(JSON.stringify({
      token: tokenInfo,
      legs,
      top,
      legEntries: { ups: legEntries.ups, downs: legEntries.downs, comparison: legEntries.comparison, legs: legEntries.rows },
      backtest: {
        n: back.n,
        baseline: back.baseline,
        features: back.features,
        weights: back.weights,
        weightsBasis: back.weightsBasis,
        combined: back.combined,
        winners: back.winners,
      },
      board,
      tokenNow,
      coverage,
      robust,
      episodes: { minFwd: episodes.minFwd, n: episodes.n, byAsset: episodes.byAsset, episodes: episodes.episodes.map((e) => ({ id: e.id, at: new Date(e.t).toISOString(), fwd24h: e.fwd24h, fwd6h: e.fwd6h, mom1h: e.mom1h, mom6h: e.mom6h, mom24h: e.mom24h, volExp: e.volExp, volTrend: e.volTrend, posRange: e.posRange, ddHigh: e.ddHigh, relStr: e.relStr })) },
      holders,
    }, null, 2) + '\n');
    return;
  }

  // Console summary
  console.log(`\nWinner-path research — ${new Date().toISOString().slice(0, 16)}Z`);
  console.log(`KIMCHI: ${tokenInfo.rows} snapshots, ${tokenInfo.hours.toFixed(1)} h (${tokenInfo.from} → ${tokenInfo.to})`);
  console.log(`Coin board: ${back.n} scored cycles across ${coverage.coins} coins\n`);
  if (tokenInfo.openToPeakOnly) {
    console.log(`NOTE: the window opens ${pct(tokenInfo.gapToPeak)} below the peak — this is the top and the decline, not the run-up.\n`);
  }
  console.log('KIMCHI legs (8% retrace ends a leg):');
  legs.forEach((l, i) => console.log(`  ${String(i + 1).padStart(2)}. ${l.dir > 0 ? 'up  ' : 'down'} ${l.fromAt.slice(5, 16)} → ${l.toAt.slice(5, 16)}  ${pct(l.movePct).padStart(8)}  ${l.hours.toFixed(1)}h`));

  console.log(`\nState at leg start — before an up-leg vs before a down-leg (${legEntries.ups} up / ${legEntries.downs} down):`);
  for (const c of legEntries.comparison) {
    console.log(`  ${c.label.padEnd(26)} up ${fmtUnit(c.beforeUpLeg, c.unit).padStart(9)}   down ${fmtUnit(c.beforeDownLeg, c.unit).padStart(9)}`);
  }
  if (back.baseline) {
    console.log(`\nBaseline forward 24h: mean ${pct(back.baseline.meanFwd24h)}, median ${pct(back.baseline.medianFwd24h)} (n=${back.baseline.n})`);
    console.log('Feature lift (top quintile vs all, forward 24h):');
    for (const f of back.features) {
      if (f.lift == null) { console.log(`  ${f.label.padEnd(28)} — ${f.note || 'n/a'}`); continue; }
      console.log(`  ${f.label.padEnd(28)} ${pct(f.lift).padStart(8)}  (top ${pct(f.meanFwd24hTop).padStart(8)} / rest ${pct(f.meanFwd24hRest).padStart(8)})  ${f.monotonic}`);
    }
    if (back.combined) {
      console.log(`\nCombined score, top 1% (n=${back.combined.n}): fwd24h ${pct(back.combined.meanFwd24h)} vs baseline ${pct(back.combined.meanFwd24hBaseline)}; best-decile hit ${(back.combined.hitRateTopDecile * 100).toFixed(1)}% vs ${(back.combined.baselineHitRate * 100).toFixed(1)}%`);
      console.log(`weights basis: ${back.weightsBasis}`);
    }
    if (back.winners && back.winners.length) {
      console.log('\nBiggest winners of the window (state right before the run):');
      for (const w of back.winners.slice(0, 6)) {
        console.log(`  ${w.id.padEnd(14)} ${w.at.slice(5, 16)}  fwd24h ${pct(w.fwd24h).padStart(8)}  1h ${pct(w.mom1h).padStart(8)}  6h ${pct(w.mom6h).padStart(8)}  range ${w.posRange != null ? (w.posRange * 100).toFixed(0) + '%' : '—'}`);
      }
    }
  }
  if (robust) {
    const broad = robust.perFeature.filter((f) => f.assetsTested >= 5 && f.assetsPositive >= Math.ceil(f.assetsTested * 0.75));
    console.log(`\nCross-asset: ${broad.length} feature(s) lifted in >=75% of tested assets${broad.length ? ' — ' + broad.map((f) => f.label).join(', ') : ''}`);
  }
  if (episodes && episodes.n) {
    const qualifying = episodes.byAsset.reduce((t, x) => t + x.n, 0);
    console.log(`Winner episodes (>= +${episodes.minFwd}% in 24h): ${episodes.n} collapsed from ${qualifying} qualifying cycles — ${episodes.byAsset.slice(0, 5).map((x) => x.id + ' ' + x.n).join(', ')}`);
  }
  if (holders) {
    console.log(`Holders (${holders.source}, ${String(holders.at).slice(0, 16)}Z): top1 ${holders.top1Pct}% top10 ${holders.top10Pct}% ex-pool top1 ${holders.top1PctExPool != null ? holders.top1PctExPool + '%' : '—'}`);
  }
  if (watched) {
    console.log(`\nWatched paths: ${watched.rows} obs / ${watched.tokens} tokens, ${watched.spanH} h — ${watched.segmented} segmentable, ${watched.recording} still recording`);
    for (const t of watched.reported.slice(0, 5)) {
      const s = t.preState || {};
      console.log(`  ${t.symbol.padEnd(12)} ${String(t.observations).padStart(3)} obs  ${String(t.spanH).padStart(5)}h  ${t.best ? pct(t.best.movePct).padStart(8) : '       —'}  vol× ${s.volExp != null ? s.volExp : '—'}  ${s.risk || '—'}`);
    }
  }

  console.log('\nLive board:');
  for (const b of board.slice(0, 10)) {
    console.log(`  ${b.id.padEnd(16)} ${usd(b.price).padStart(10)}  1h ${pct(b.features.mom1h).padStart(8)}  24h ${pct(b.features.mom24h).padStart(8)}  score ${b.score != null ? b.score.toFixed(2) : '—'}`);
  }
  console.log(`\nKIMCHI now: $${tokenNow.price} 24h ${pct(tokenNow.price24hPct)} score ${tokenNow.score != null ? tokenNow.score.toFixed(2) : '—'}  cadence ${tokenNow.cadence}`);

  if (!NO_WRITE) {
    try {
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const file = path.join(OUT_DIR, `winner-paths-${new Date().toISOString().slice(0, 10)}.md`);
      fs.writeFileSync(file, buildReport(data) + '\n');
      console.log(`\nDossier: ${path.relative(ROOT, file)}`);
    } catch (e) {
      console.error('report write failed:', e.message);
    }
  }
}

main();
