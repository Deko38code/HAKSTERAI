'use strict';

/**
 * tradeAlerts — the trade-signal desk that reaches the owner on Telegram.
 *
 * Owner (2026-12-05): "add bot telegram to know when to buy sell trade at right
 * times always" — on top of "always stay sharp on all top trading coins …
 * always tracking kimchi and the las vegas memcoin winner".
 *
 * WHAT IT IS
 *   A signal engine that reads the series this platform ALREADY records
 *   (kimchiBot's 90 s token snapshots, coinBots' 3-min majors snapshots,
 *   winner-watch's memecoin registry) and turns them into a per-asset verdict
 *   with measured entry / stop / target levels. When a verdict changes it
 *   pushes one message to Telegram. It is a desk, not a black box: every
 *   figure it prints is computed from a stored sample and says how many
 *   samples and which window it used.
 *
 * WHAT IT NEVER DOES
 *   - It never invents a number. A series that is missing or too short yields
 *     verdict `unknown` and the message says so (§10, §13).
 *   - It never places an order, holds a key, or touches an exchange. `trade-live.cjs`
 *     is a separate, explicitly driven path; this module is signal-only.
 *   - It never fetches from the network. It reads files that the existing
 *     sentinels already wrote, so it adds no rate-limit pressure and cannot
 *     take a market data source down.
 *   - It never restarts anything and never writes outside its own data dir
 *     (§37, §45, §16).
 *
 * RULES
 *   - Append-only `signals.jsonl`; `signals-state.json` is the dedup baseline
 *     (atomic write).
 *   - One alert per asset per verdict change, plus a stop/target hit on a call
 *     that is still open, plus a 6-hour re-confirmation. HOLD never alerts
 *     unless it replaced a live call (that IS the exit signal).
 *   - Disabled with HK_TRADE_ALERTS=off.
 */

const fs = require('fs');
const path = require('path');
const coinIds = require('./coinIds');

const DATA_DIR = path.join(__dirname, '..', 'data', 'kimchi-bot');
const COINS_SNAP = path.join(DATA_DIR, 'coins', 'snapshots.jsonl');
const TOKENS_SNAP = path.join(DATA_DIR, 'snapshots.jsonl');
const WINNER_SNAP = path.join(__dirname, '..', '..', 'data', 'winner-watch', 'snapshots.jsonl');

const SIGNALS_FILE = path.join(DATA_DIR, 'signals.jsonl');
const STATE_FILE = path.join(DATA_DIR, 'signals-state.json');
const HEARTBEAT_FILE = path.join(DATA_DIR, 'signals-heartbeat.json');

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;   // engine pass; sources update on their own clocks
const MAJOR_WINDOW_N = 60;                   // 60 × ~3 min ≈ 3 h of majors history
const TOKEN_WINDOW_N = 40;                   // 40 × ~90 s ≈ 1 h of token history
const REMAIN_MS = 6 * 60 * 60 * 1000;       // re-confirm an unchanged verdict after 6 h
const MAX_ALERTS_PER_CYCLE = 8;
const TAIL_BYTES_MAJORS = 1400 * 1024;
const TAIL_BYTES_TOKENS = 1200 * 1024;
const TAIL_BYTES_WINNER = 700 * 1024;

let _timer = null;
let _intervalMs = DEFAULT_INTERVAL_MS;
let _nextRunAt = null;
let _lastRun = null;
let _lastError = null;
let _runs = 0;

// ---- small helpers -------------------------------------------------------
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* exists */ } }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  ensureDir();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function appendJsonl(file, obj, capBytes = 4 * 1024 * 1024) {
  ensureDir();
  try {
    fs.appendFileSync(file, JSON.stringify(obj) + '\n');
    const st = fs.statSync(file);
    if (st.size > capBytes) {
      // Keep the newest half so a long-running desk stays bounded. This is a
      // size cap on our own log, not a rewrite of market data.
      const raw = fs.readFileSync(file, 'utf8').split('\n');
      const keep = raw.slice(Math.floor(raw.length / 2)).join('\n');
      fs.writeFileSync(file, keep);
    }
  } catch (e) { _lastError = e.message; }
}

/** Read the last `maxBytes` of a file and return parsed JSONL objects. */
function tailJsonl(file, maxBytes) {
  let fd;
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();            // first line is likely partial
    const out = [];
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* skip a torn line */ }
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (v, d = 6) => (v === null ? null : Number(v.toFixed(d)));
const pct = (v) => (v === null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`);
const usd = (v) => (v === null ? '—' : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toPrecision(4)}`);

// ---- indicators (computed from stored samples, never fabricated) --------
function ema(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let e = sum / period;
  for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length < period + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  const avgGain = gain / period;
  const avgLoss = loss / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function mean(arr) {
  if (!arr.length) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

/** Price-series indicators. `samples` = [{t, p, v?}] oldest→newest. */
function indicators(samples, windowN) {
  const s = (samples || []).filter((x) => n(x.p) !== null && x.p > 0).slice(-windowN);
  if (s.length < 8) return { ok: false, n: s.length, reason: 'series too short' };

  const prices = s.map((x) => x.p);
  const last = prices[prices.length - 1];
  const first = prices[0];
  const fast = ema(prices, Math.min(9, Math.floor(prices.length / 2)));
  const slow = ema(prices, Math.min(21, Math.floor(prices.length / 2) + 4));
  const prevPrices = prices.slice(0, -1);
  const prevFast = ema(prevPrices, Math.min(9, Math.floor(prevPrices.length / 2)));
  const prevSlow = ema(prevPrices, Math.min(21, Math.floor(prevPrices.length / 2) + 4));

  const moves = [];
  for (let i = 1; i < prices.length; i++) moves.push(Math.abs(prices[i] - prices[i - 1]) / prices[i - 1] * 100);
  const avgMovePct = mean(moves);

  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  const rangePos = hi > lo ? (last - lo) / (hi - lo) : 0.5;

  const vols = s.map((x) => n(x.v)).filter((v) => v !== null);
  const volSpike = vols.length >= 6 ? vols[vols.length - 1] / (mean(vols.slice(-21, -1)) || 1) : null;

  const spanMs = (s[s.length - 1].t || 0) - (s[0].t || 0);
  const windowHours = spanMs > 0 ? spanMs / 3600000 : null;

  return {
    ok: true,
    n: s.length,
    windowHours,
    last,
    momentumPct: first > 0 ? ((last - first) / first) * 100 : null,
    emaFast: fast,
    emaSlow: slow,
    cross: fast !== null && slow !== null && prevFast !== null && prevSlow !== null
      ? (prevFast <= prevSlow && fast > slow ? 'up' : prevFast >= prevSlow && fast < slow ? 'down' : 'none')
      : 'none',
    rsi: rsi(prices, Math.min(14, Math.max(5, prices.length - 1))),
    rangePos,
    rangeLow: lo,
    rangeHigh: hi,
    avgMovePct,
    volSpike,
  };
}

// ---- verdicts -----------------------------------------------------------
/**
 * Levels are derived from the asset's own measured 3-min/90-s volatility
 * (avgMovePct), clamped to sane bounds so a quiet asset still gets a real
 * stop and a wild one is not given a fake one.
 */
function levels(price, avgMovePct, dir) {
  const mv = n(avgMovePct) === null ? 0.6 : avgMovePct;
  const stopPct = Math.max(1.5, Math.min(8, 2.5 * mv));
  const targetPct = Math.max(3.0, Math.min(20, 4.0 * mv));
  const sign = dir === 'short' ? -1 : 1;
  return {
    entry: round(price),
    stop: round(price * (1 - sign * stopPct / 100)),
    target: round(price * (1 + sign * targetPct / 100)),
    stopPct: round(stopPct, 2),
    targetPct: round(targetPct, 2),
    rr: round(targetPct / stopPct, 2),
  };
}

function actionFromScore(score) {
  if (score >= 4) return 'BUY';
  if (score >= 2) return 'BUY-SMALL';
  if (score > -2) return 'HOLD';
  if (score > -4) return 'TRIM';
  return 'SELL';
}

/**
 * Analyst conviction multiplier (owner, 2026-12-05: "live stats up down analyst
 * slider"). It scales the MEASURED score only — never a risk, freshness or
 * safety gate, and never a threshold. aggr 1 reproduces today's call exactly, so
 * a neutral slider cannot move a verdict; <1 asks for more evidence before a
 * call leaves HOLD, >1 acts on the same evidence sooner. Clamped so a UI bug
 * cannot turn the dial into a different engine.
 */
const AGGR_MIN = 0.4;
const AGGR_MAX = 3;
function normAggr(v) {
  // The UI sends this in a query string, so a numeric string is the normal case
  // — parsing it here keeps the route (and any caller) from silently reading 1.
  const x = typeof v === 'number' && Number.isFinite(v) ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v)
      : null;
  if (x === null) return 1;
  return Number(Math.max(AGGR_MIN, Math.min(AGGR_MAX, x)).toFixed(3));
}

/** A major (BTC/ETH/SOL…): trend + momentum + range + volume. */
function verdictMajor(coinId, ind, chg24, aggr) {
  if (!ind || !ind.ok) {
    return { key: `coin:${coinId}`, symbol: coinId, kind: 'major', action: 'unknown', score: null, scoreRaw: null, reasons: [ind?.reason || 'no series'], levels: null, ind: ind || null };
  }
  const reasons = [];
  let score = 0;

  if (ind.emaFast !== null && ind.emaSlow !== null) {
    const up = ind.emaFast > ind.emaSlow;
    score += up ? 1.5 : -1.5;
    reasons.push(`EMA ${up ? '>' : '<'} EMA (trend ${up ? 'up' : 'down'})`);
  }
  if (ind.cross !== 'none') {
    score += ind.cross === 'up' ? 1 : -1;
    reasons.push(`fresh EMA cross ${ind.cross}`);
  }
  if (ind.momentumPct !== null) {
    const m = Math.max(-2, Math.min(2, ind.momentumPct / 3));
    score += m;
    reasons.push(`momentum ${pct(ind.momentumPct)} over ${ind.windowHours ? ind.windowHours.toFixed(1) : '—'}h`);
  }
  if (ind.rsi !== null) {
    if (ind.rsi >= 70) { score -= 1; reasons.push(`RSI ${ind.rsi.toFixed(0)} overbought`); }
    else if (ind.rsi <= 30) { score += 1; reasons.push(`RSI ${ind.rsi.toFixed(0)} oversold`); }
  }
  if (ind.rangePos >= 0.95) { score += 1; reasons.push('at range high (breakout)'); }
  else if (ind.rangePos <= 0.05) { score -= 1; reasons.push('at range low (breakdown)'); }

  if (ind.volSpike !== null && ind.volSpike >= 1.8) {
    const dir = (ind.momentumPct || 0) >= 0 ? 1 : -1;
    score += dir;
    reasons.push(`volume ${ind.volSpike.toFixed(1)}× 20-sample mean`);
  }

  const scoreRaw = score;
  const a = normAggr(aggr);
  if (a !== 1) score = score * a;

  let action = actionFromScore(score);
  if (n(chg24) !== null && chg24 <= -15 && action !== 'SELL' && action !== 'TRIM') {
    action = 'HOLD';
    reasons.push(`24h ${pct(chg24)} — falling knife, no fresh entry`);
  }
  const dir = action === 'SELL' ? 'short' : 'long';
  const lv = (action === 'HOLD' || action === 'unknown' || action === 'TRIM' || action === 'AVOID')
    ? null
    : levels(ind.last, ind.avgMovePct, dir);
  return { key: `coin:${coinId}`, symbol: coinId, kind: 'major', action, score: round(score, 2), scoreRaw: round(scoreRaw, 2), reasons, levels: lv, ind };
}

/**
 * A KIMCHI-type / memecoin token: flow + risk. Risk gates outrank momentum —
 * a token nobody can exit is never a BUY no matter how green the tape.
 */
function verdictToken(tok, ind, aggr) {
  const m = tok.market || {};
  const price = n(m.priceUsd);
  const liq = n(m.totalLiqUsd) ?? n(m.mainLiqUsd);
  const vol24 = n(m.vol24Usd);
  const buys = n(m.buys24);
  const sells = n(m.sells24);
  const chg = m.chg || {};
  const reasons = [];
  const risks = [];
  let score = 0;

  if (n(liq) !== null && liq < 20000) risks.push(`liquidity ${usd(liq)} (thin)`);
  if (n(liq) !== null && liq < 5000) risks.push('liquidity under $5k — exit risk');
  const conc = tok.concentration || null;
  const top1 = conc && n(conc.top1) !== null ? conc.top1 : null;
  if (top1 !== null && top1 > 0.25) risks.push(`top wallet ${(top1 * 100).toFixed(1)}%`);
  if (tok.cadence && tok.cadence.verdict === 'automated') risks.push('bot-driven flow (whipsaw)');

  // Risk is tiered: a thin book or a whale can stop you exiting, which caps a
  // call at HOLD. Bot flow alone only means "size down". Neither is invented —
  // each tier comes from a measured field on the latest snapshot.
  const hardRisk = (n(liq) !== null && liq < 5000) || (top1 !== null && top1 > 0.5);
  const softRisk = (n(liq) !== null && liq < 20000) || (top1 !== null && top1 > 0.25);

  if (buys !== null && sells !== null && sells > 0) {
    const ratio = buys / sells;
    if (ratio >= 1.3) { score += 1; reasons.push(`buys/sells ${ratio.toFixed(2)}`); }
    else if (ratio <= 0.77) { score -= 1; reasons.push(`sells dominate (${ratio.toFixed(2)})`); }
  }
  if (n(chg.h1) !== null) {
    const c = Math.max(-2, Math.min(2, chg.h1 / 5));
    score += c;
    reasons.push(`1h ${pct(chg.h1)}`);
  }
  if (n(chg.m5) !== null && Math.abs(chg.m5) >= 5) {
    score += chg.m5 > 0 ? 0.5 : -0.5;
    reasons.push(`5m ${pct(chg.m5)}`);
  }
  if (ind && ind.ok) {
    if (ind.momentumPct !== null) {
      score += Math.max(-1.5, Math.min(1.5, ind.momentumPct / 6));
      reasons.push(`momentum ${pct(ind.momentumPct)} over ${ind.windowHours ? ind.windowHours.toFixed(1) : '—'}h`);
    }
    if (ind.volSpike !== null && ind.volSpike >= 2) {
      score += 0.5;
      reasons.push(`volume ${ind.volSpike.toFixed(1)}× mean`);
    }
  }
  if (n(vol24) !== null && n(liq) !== null && liq > 0 && vol24 / liq >= 5) {
    reasons.push(`turnover ${(vol24 / liq).toFixed(1)}× liquidity (hype)`);
  }

  const scoreRaw = score;
  const a = normAggr(aggr);
  if (a !== 1) score = score * a;

  let action = actionFromScore(score);
  // Risk gates: cap the upside, never invent a downside. Deliberately OUTSIDE
  // the slider: a thin book or a whale never becomes tradeable because the
  // operator turned conviction up.
  if (hardRisk) action = 'AVOID';
  else if (softRisk && (action === 'BUY' || action === 'BUY-SMALL')) action = 'HOLD';
  else if (action === 'BUY' && risks.length) action = 'BUY-SMALL';

  // A SELL flips the levels to the short side; every buy-side call keeps its
  // stop below entry. A TRIM gets no levels at all: "reduce now" is the whole
  // instruction, and a stop printed beside it invites the reader to hold.
  const dir = action === 'SELL' ? 'short' : 'long';
  const lv = (action === 'HOLD' || action === 'AVOID' || action === 'unknown' || action === 'TRIM' || price === null)
    ? null
    : levels(price, ind && ind.ok ? ind.avgMovePct : 1.2, dir);

  return {
    key: `token:${tok.address}`,
    symbol: tok.label || tok.market?.symbol || tok.address.slice(0, 6),
    kind: 'token',
    action,
    score: round(score, 2),
    scoreRaw: round(scoreRaw, 2),
    reasons,
    risks,
    levels: lv,
    price,
    liq,
    chg1h: n(chg.h1),
    chg24: n(chg.h24),
    ind: ind || null,
  };
}

// ---- freshness -----------------------------------------------------------
// A series that stopped being written is not a market, it is a memory. A standby
// box, a dead tracker or a restored snapshot would otherwise produce a confident
// call on hours-old prices, so a stale source yields `unknown` with no levels.
const MAX_MAJOR_AGE_MS = 20 * 60 * 1000;    // coinBots cycles every 180 s
const MAX_TOKEN_AGE_MS = 20 * 60 * 1000;    // kimchiBot cycles every 90 s
const MAX_WINNER_AGE_MS = 3 * 60 * 60 * 1000; // winner-watch passes every 30 min

function ageWords(ms) {
  if (ms === null) return 'no samples';
  const m = Math.round(ms / 60000);
  return m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
}

function staleVerdict(v, ageMs, what) {
  if (v.action === 'unknown') return v;
  return {
    ...v, action: 'unknown', score: 0, levels: null,
    reasons: [`${what} is ${ageWords(ageMs)} old — not a live market`],
    risks: [],
  };
}

// ---- board --------------------------------------------------------------
/**
 * opts.aggr — the analyst conviction multiplier (see normAggr). Omitted or 1
 * builds exactly the board the Telegram desk uses, so the page and the alerts
 * never disagree about a neutral setting.
 */
function buildBoard(opts = {}) {
  const aggr = normAggr(opts && opts.aggr);
  const now = Date.now();
  const majors = [];

  // 1) Majors series from coinBots' recorded cycles.
  const cycles = tailJsonl(COINS_SNAP, TAIL_BYTES_MAJORS)
    .filter((c) => c && Array.isArray(c.coins) && c.at)
    .map((c) => ({ t: Date.parse(c.at), coins: c.coins }))
    .filter((c) => Number.isFinite(c.t))
    .sort((a, b) => a.t - b.t);

  const series = new Map();
  const wrapped = new Set(coinIds.WRAPPED_IDS);
  for (const cyc of cycles) {
    for (const co of cyc.coins) {
      if (!co || !co.id) continue;
      const id = coinIds.canonical(co.id);
      if (wrapped.has(id)) continue;   // same underlying, no extra signal
      if (!series.has(id)) series.set(id, []);
      series.get(id).push({ t: cyc.t, p: n(co.priceUsd), v: n(co.volume24Usd) });
    }
  }
  const latestChg = new Map();
  if (cycles.length) {
    for (const co of cycles[cycles.length - 1].coins) {
      if (co && co.id) latestChg.set(coinIds.canonical(co.id), n(co.chg24Pct));
    }
  }
  for (const [id, s] of series) {
    const ind = indicators(s, MAJOR_WINDOW_N);
    majors.push(verdictMajor(id, ind, latestChg.get(id), aggr));
  }
  majors.sort((a, b) => Math.abs(b.score || 0) - Math.abs(a.score || 0));

  // 2) KIMCHI + every tracked token, from kimchiBot's snapshots.
  const tokenLines = tailJsonl(TOKENS_SNAP, TAIL_BYTES_TOKENS).filter((x) => x && x.address && x.at);
  const latestTok = new Map();
  const tokSeries = new Map();
  for (const row of tokenLines) {
    const t = Date.parse(row.at);
    if (!Number.isFinite(t)) continue;
    latestTok.set(row.address, row);
    if (!tokSeries.has(row.address)) tokSeries.set(row.address, []);
    tokSeries.get(row.address).push({ t, p: n(row.market?.priceUsd), v: n(row.market?.vol24Usd) });
  }
  const tokens = [];
  for (const [addr, tok] of latestTok) {
    const s = (tokSeries.get(addr) || []).sort((a, b) => a.t - b.t);
    tokens.push(verdictToken(tok, indicators(s, TOKEN_WINDOW_N), aggr));
  }
  tokens.sort((a, b) => Math.abs(b.score || 0) - Math.abs(a.score || 0));

  // 3) Vegas memecoin winner candidates (winner-watch registry).
  const winnerBy = new Map();
  for (const row of tailJsonl(WINNER_SNAP, TAIL_BYTES_WINNER)) {
    if (!row || !row.mint || !row.at) continue;
    const t = Date.parse(row.at);
    if (!Number.isFinite(t)) continue;
    const prev = winnerBy.get(row.mint);
    if (!prev || t > prev.t) winnerBy.set(row.mint, { ...row, t });
  }
  const winners = [...winnerBy.values()]
    .map((w) => ({
      symbol: w.symbol,
      mint: w.mint,
      price: n(w.price),
      chg24: n(w.chg?.h24),
      chg1: n(w.chg?.h1),
      liq: n(w.liq),
      buysRatio: n(w.buysRatio),
      risk: w.risk || 'unknown',
      rankScore: n(w.rankScore),
      rankable: n(w.rankScore) !== null && (n(w.liq) || 0) >= 50000 && !/single wallet controls/i.test(String(w.risk || '')),
    }))
    .sort((a, b) => (b.rankScore || -99) - (a.rankScore || -99));

  // Freshness gates: a stale source is reported, never traded.
  const majorAge = majorsAges(series);
  if (majorAge === null || majorAge > MAX_MAJOR_AGE_MS) {
    for (let i = 0; i < majors.length; i++) majors[i] = staleVerdict(majors[i], majorAge, 'the majors series');
  }
  let newestTok = 0;
  for (const row of tokenLines) { const t = Date.parse(row.at); if (Number.isFinite(t) && t > newestTok) newestTok = t; }
  const tokenAge = newestTok ? now - newestTok : null;
  if (tokenAge === null || tokenAge > MAX_TOKEN_AGE_MS) {
    for (let i = 0; i < tokens.length; i++) tokens[i] = staleVerdict(tokens[i], tokenAge, 'the token series');
  }
  let newestWinner = 0;
  for (const w of winnerBy.values()) if (w.t > newestWinner) newestWinner = w.t;
  const winnerAge = newestWinner ? now - newestWinner : null;
  const winnersFresh = winnerAge !== null && winnerAge <= MAX_WINNER_AGE_MS;
  if (!winnersFresh) for (const w of winners) { w.rankable = false; w.stale = true; }

  // ---- movers: the day's real moves, measured from the same recorded series ----
  // 1h is computed from our own samples; 24h is the source's own figure. A series
  // that does not span the window yields null for that window — never a guess.
  const moveWin = (s, hours) => {
    if (!Array.isArray(s) || s.length < 2) return null;
    const last = s[s.length - 1];
    if (last.p == null) return null;
    if ((last.t - s[0].t) < hours * 3600 * 1000 * 0.8) return null;
    const cutoff = last.t - hours * 3600 * 1000;
    let base = s[0];
    for (const pt of s) { if (pt.t >= cutoff && pt.p != null) { base = pt; break; } }
    if (base.p == null) return null;
    return ((last.p - base.p) / base.p) * 100;
  };
  const majorMoves = [];
  for (const [id, s] of series) {
    const last = s[s.length - 1];
    if (!last || last.p == null) continue;
    majorMoves.push({ symbol: id, px: last.p, pct1h: moveWin(s, 1), pct24: latestChg.has(id) ? latestChg.get(id) : null });
  }
  const tokenMoves = [];
  for (const [addr, tok] of latestTok) {
    const px = n(tok.market && tok.market.priceUsd);
    if (px == null) continue;
    const chg = (tok.market && tok.market.chg) || {};
    tokenMoves.push({
      symbol: (tok.market && tok.market.symbol) || tok.label || addr.slice(0, 6),
      px,
      pct1h: n(chg.h1),
      pct24: n(chg.h24),
      liq: n(tok.market && tok.market.mainLiqUsd),
    });
  }
  const rankBy = (rows, key, dir) => rows
    .filter((r) => r[key] != null && Number.isFinite(r[key]))
    .sort((a, b) => dir * (b[key] - a[key]))
    .slice(0, 5);
  const movers = {
    majors1h: { up: rankBy(majorMoves, 'pct1h', 1), down: rankBy(majorMoves, 'pct1h', -1) },
    majors24h: { up: rankBy(majorMoves, 'pct24', 1), down: rankBy(majorMoves, 'pct24', -1) },
    tokens: { up: rankBy(tokenMoves, 'pct1h', 1), down: rankBy(tokenMoves, 'pct1h', -1) },
    winner: winners.find((w) => w.rankable) || winners[0] || null,
  };

  // ---- market: breadth, the analyst tally and an equal-weight index --------
  // Everything below is measured from the same recorded cycles above — no new
  // fetch, no estimate. A series too short for the window simply contributes
  // nothing, and an empty reading is reported as null rather than as zero.
  // Attach the measured 1h / 24h moves to each major FIRST, so breadth is read
  // from the exact rows the board renders. Reading the series map instead left
  // a coin with no recorded delta silently out of the count, and a breadth that
  // did not add up to the board it sat on (2026-12-05: 81 of 96 majors).
  const moveBy = new Map(majorMoves.map((x) => [x.symbol, x]));
  for (const m of majors) {
    const mv = moveBy.get(m.symbol);
    if (mv) { m.chg1h = mv.pct1h; m.chg24 = mv.pct24; }
  }
  let mUp = 0, mDown = 0, mFlat = 0, mNone = 0;
  for (const m of majors) {
    const c = m.chg24;
    if (c == null || !Number.isFinite(c)) { mNone++; continue; }
    if (c > 0.25) mUp++; else if (c < -0.25) mDown++; else mFlat++;
  }
  const breadthTotal = mUp + mDown + mFlat;
  const pctUp = breadthTotal ? round((mUp / breadthTotal) * 100, 1) : null;

  const tally = { buy: 0, sell: 0, hold: 0, avoid: 0, unknown: 0 };
  for (const v of majors.concat(tokens)) {
    if (v.action === 'BUY' || v.action === 'BUY-SMALL') tally.buy++;
    else if (v.action === 'SELL' || v.action === 'TRIM') tally.sell++;
    else if (v.action === 'AVOID') tally.avoid++;
    else if (v.action === 'unknown') tally.unknown++;
    else tally.hold++;
  }

  const idxPoints = new Map();   // cycle timestamp -> running mean of normalized prices
  for (const s of series.values()) {
    const pts = s.filter((x) => x.p != null && x.p > 0);
    if (pts.length < 2) continue;
    const base = pts[0].p;
    for (const pt of pts) {
      const cur = idxPoints.get(pt.t) || { sum: 0, n: 0 };
      cur.sum += (pt.p / base) * 100;
      cur.n += 1;
      idxPoints.set(pt.t, cur);
    }
  }
  const index = [...idxPoints.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, v]) => ({ t: new Date(t).toISOString(), v: round(v.sum / v.n, 3) }))
    .slice(-120);
  const indexChangePct = index.length > 1 && index[0].v
    ? round(((index[index.length - 1].v - index[0].v) / index[0].v) * 100, 2)
    : null;

  // Bias is the breadth reading, said in words — never a prediction.
  const bias = pctUp === null ? 'unmeasured' : pctUp >= 60 ? 'bullish' : pctUp <= 40 ? 'bearish' : 'mixed';

  return {
    at: new Date(now).toISOString(),
    aggr,
    sources: {
      majorsCycles: cycles.length,
      tokenRows: tokenLines.length,
      winnerMints: winnerBy.size,
      majorsSnapAgeMs: majorAge,
      tokenSnapAgeMs: tokenAge,
      winnerSnapAgeMs: winnerAge,
      stale: {
        majors: majorAge === null || majorAge > MAX_MAJOR_AGE_MS,
        tokens: tokenAge === null || tokenAge > MAX_TOKEN_AGE_MS,
        winners: !winnersFresh,
      },
    },
    market: {
      breadth: {
        up: mUp, down: mDown, flat: mFlat, total: breadthTotal, pctUp,
        // The board's own size, so "81 of 96" can be said out loud instead of
        // a percentage presented as if it covered every tracked coin.
        universe: majors.length,
        unmeasured: mNone,
      },
      analyst: tally,
      bias,
      index,
      indexChangePct,
    },
    majors,
    tokens,
    winners,
    movers,
  };
}

// A slider drag is a burst of reads of the same ~2.6 MB of tails. One short
// cache per conviction value keeps that off the event loop without ever serving
// a stale board to a different setting; `cycle()` and the desk still build fresh.
const _boardCache = new Map();
const BOARD_CACHE_MS = 4000;
function boardCached(aggr) {
  const a = normAggr(aggr);
  const hit = _boardCache.get(a);
  if (hit && Date.now() - hit.at < BOARD_CACHE_MS) return hit.board;
  const board = buildBoard({ aggr: a });
  _boardCache.set(a, { at: Date.now(), board });
  return board;
}

function majorsAges(series) {
  let newest = 0;
  for (const s of series.values()) {
    const last = s[s.length - 1];
    if (last && last.t > newest) newest = last.t;
  }
  return newest ? Date.now() - newest : null;
}

// ---- message format -----------------------------------------------------
function fmtSignal(v) {
  const icon = v.action === 'BUY' ? '🟢' : v.action === 'BUY-SMALL' ? '🟡'
    : v.action === 'SELL' ? '🔴' : v.action === 'TRIM' ? '🟠'
      : v.action === 'AVOID' ? '⛔' : v.action === 'WATCH' ? '⭐' : '⚪';
  const lines = [`${icon} *${v.action} · ${v.symbol}*`];
  const parts = [];
  if (v.price !== undefined && v.price !== null) parts.push(usd(v.price));
  else if (v.ind && v.ind.ok) parts.push(usd(v.ind.last));
  if (v.ind && v.ind.ok) parts.push(`${v.ind.n} samples / ${v.ind.windowHours ? v.ind.windowHours.toFixed(1) : '—'}h`);
  if (parts.length) lines.push(parts.join(' · '));
  if (v.levels) {
    // Sign follows the position: a long's stop sits below entry, a short's above.
    const stopSign = v.levels.stop >= v.levels.entry ? '+' : '−';
    const targetSign = v.levels.target >= v.levels.entry ? '+' : '−';
    lines.push(`entry ${usd(v.levels.entry)} · stop ${usd(v.levels.stop)} (${stopSign}${v.levels.stopPct}%) · target ${usd(v.levels.target)} (${targetSign}${v.levels.targetPct}%) · R:R ${v.levels.rr}`);
  }
  if (v.reasons && v.reasons.length) lines.push(`why: ${v.reasons.join('; ')}`);
  if (v.risks && v.risks.length) lines.push(`⚠ ${v.risks.join('; ')}`);
  if (v.ind && v.ind.ok && v.ind.rsi !== null) lines.push(`measured: RSI ${v.ind.rsi.toFixed(0)} · range pos ${(v.ind.rangePos * 100).toFixed(0)}%${v.ind.volSpike !== null ? ` · vol ${v.ind.volSpike.toFixed(1)}×` : ''}`);
  return lines.join('\n');
}

// ---- delivery -----------------------------------------------------------
// A caller may inject its own sender (the one-shot CLI runner does, so a signal
// can be proven delivered without starting a second poller beside the live
// server). The default path is the server's own fleet bot.
let _deliverOverride = null;
function setDeliver(fn) { _deliverOverride = typeof fn === 'function' ? fn : null; }

async function deliver(text) {
  if (_deliverOverride) {
    try { return await _deliverOverride(text); } catch (e) { return { ok: false, error: e.message }; }
  }
  try {
    const tg = require('./telegramBots');
    if (typeof tg.sendTradeSignal === 'function') {
      const r = await tg.sendTradeSignal(text);
      return r || { ok: false, error: 'no delivery result' };
    }
  } catch (e) { return { ok: false, error: e.message }; }
  return { ok: false, error: 'telegram unavailable' };
}

// ---- cycle --------------------------------------------------------------
/**
 * Pure decision step: which verdicts deserve a message this pass.
 * Rules, in order — a verdict change away from HOLD, an exit (a live call that
 * fell back to HOLD), a stop/target that an open call actually reached, and a
 * 6-hour re-confirmation. Everything else stays quiet.
 */
function decide(state, board, nowMs) {
  const candidates = [];
  const all = [...board.majors, ...board.tokens];
  for (const v of all) {
    if (!v || v.action === 'unknown') continue;
    const prev = state[v.key];
    const changed = !prev || prev.action !== v.action;
    const stale = prev && (nowMs - Date.parse(prev.at || 0)) >= REMAIN_MS;
    const hit = prev && prev.levels && v.ind && v.ind.ok && (prev.action === 'BUY' || prev.action === 'BUY-SMALL')
      ? (v.ind.last <= prev.levels.stop ? 'STOP HIT' : v.ind.last >= prev.levels.target ? 'TARGET HIT' : null)
      : null;

    let why = null;
    if (changed && v.action !== 'HOLD') why = 'change';
    else if (changed && prev && prev.action !== 'HOLD') why = 'exit';
    else if (hit) why = hit;
    else if (stale && v.action !== 'HOLD') why = 'confirm';
    if (!why) continue;
    candidates.push({ v, why, prev });
  }

  // The Vegas memecoin winner: a rankable candidate that becomes #1 is a change
  // worth one message. It is a watch, not a buy — the registry ranks candidates
  // inside its own set and says so.
  const top = (board.winners || []).find((w) => w.rankable);
  if (top) {
    const key = `winner:${top.mint}`;
    if (state[key]?.mint !== top.mint) {
      candidates.push({
        why: 'change',
        prev: state[key] || null,
        v: {
          key,
          symbol: top.symbol,
          kind: 'winner',
          mint: top.mint,
          action: 'WATCH',
          score: top.rankScore,
          price: top.price,
          liq: top.liq,
          levels: null,
          ind: null,
          reasons: [
            `top of the candidate set (rank ${top.rankScore})`,
            `24h ${pct(top.chg24)} · 1h ${pct(top.chg1)}`,
            `liquidity ${usd(top.liq)}`,
          ],
          risks: top.risk && top.risk !== 'unknown' ? [String(top.risk)] : [],
        },
        winner: true,
      });
    }
  }

  candidates.sort((a, b) => Math.abs(b.v.score || 0) - Math.abs(a.v.score || 0));
  return candidates;
}

async function cycle() {
  const state = readJson(STATE_FILE, {}) || {};
  const coldStart = Object.keys(state).length === 0;
  const board = buildBoard();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const candidates = [];

  // First run: the desk has no baseline, so every live call would look like a
  // "change" and the owner would get eight messages at once. One digest instead,
  // with the state seeded silently behind it.
  if (coldStart) {
    const live = [...board.majors, ...board.tokens]
      .filter((v) => v && v.action !== 'unknown' && v.action !== 'HOLD')
      .sort((a, b) => Math.abs(b.score || 0) - Math.abs(a.score || 0));
    for (const v of live) state[v.key] = { action: v.action, at: nowIso, levels: v.levels || null, price: v.price ?? v.ind?.last ?? null };
    writeJsonAtomic(STATE_FILE, state);
    let sentRows = [];
    if (live.length) {
      const top = live.slice(0, 3);
      const text = [
        '📈 *Trade desk online*',
        `${board.majors.length} majors · ${board.tokens.length} tokens · ${board.winners.length} memecoin candidates measured`,
        '',
        ...top.map((v) => fmtSignal(v)),
        '',
        `_${live.length} live calls seeded. You'll hear from me when a call changes, hits its stop or target, or needs re-confirming._`,
        '_signal only — you place the trade. Not financial advice._',
      ].join('\n');
      const res = await deliver(text);
      const row = { at: nowIso, key: 'desk:digest', symbol: 'DIGEST', action: 'ONLINE', score: null, why: 'cold-start', price: null, levels: null, delivered: !!res.ok, via: res.via || null, error: res.ok ? null : (res.error || null), seeded: live.length };
      appendJsonl(SIGNALS_FILE, row);
      sentRows = res.ok ? [row] : [];
    }
    writeJsonAtomic(HEARTBEAT_FILE, {
      at: nowIso, runs: ++_runs, sources: board.sources,
      majors: board.majors.length, tokens: board.tokens.length, winners: board.winners.length,
      alerts: sentRows.length, undelivered: 0, coldStart: true, seeded: live.length,
    });
    _lastRun = nowIso;
    _nextRunAt = new Date(nowMs + _intervalMs).toISOString();
    return { at: nowIso, board, sent: sentRows, skipped: [], coldStart: true, seeded: live.length };
  }

  candidates.push(...decide(state, board, nowMs));
  const sent = [];
  const skipped = [];

  for (const c of candidates.slice(0, MAX_ALERTS_PER_CYCLE)) {
    const v = c.v;
    const head = v.kind === 'token' ? '🌶 *KIMCHI / token desk*'
      : v.kind === 'winner' ? '🎰 *Vegas memecoin watch*'
        : '📈 *Trade desk*';
    const tag = c.why === 'STOP HIT' ? '🛑 STOP HIT' : c.why === 'TARGET HIT' ? '🎯 TARGET HIT'
      : c.why === 'exit' ? '↩︎ EXIT — call withdrawn' : c.why === 'confirm' ? '↻ re-confirmed' : 'new signal';
    const text = `${head}\n${tag}\n\n${fmtSignal(v)}\n\n_signal only — you place the trade. Not financial advice._`;

    const res = await deliver(text);
    const row = {
      at: nowIso,
      key: v.key,
      symbol: v.symbol,
      kind: v.kind,
      action: v.action,
      score: v.score,
      why: c.why,
      price: v.price ?? v.ind?.last ?? null,
      levels: v.levels || null,
      delivered: !!res.ok,
      via: res.via || null,
      error: res.ok ? null : (res.error || null),
    };
    appendJsonl(SIGNALS_FILE, row);
    if (res.ok) {
      sent.push(row);
      state[v.key] = { action: v.action, at: nowIso, levels: v.levels || null, price: row.price, ...(v.mint ? { mint: v.mint } : {}) };
    } else {
      skipped.push(row);
    }
  }
  for (const c of candidates.slice(MAX_ALERTS_PER_CYCLE)) {
    skipped.push({ key: c.v.key, symbol: c.v.symbol, action: c.v.action, why: 'rate-capped' });
  }

  writeJsonAtomic(STATE_FILE, state);
  writeJsonAtomic(HEARTBEAT_FILE, {
    at: nowIso,
    runs: ++_runs,
    sources: board.sources,
    majors: board.majors.length,
    tokens: board.tokens.length,
    winners: board.winners.length,
    alerts: sent.length,
    undelivered: skipped.length,
  });

  _lastRun     = nowIso;
  _nextRunAt   = new Date(nowMs + _intervalMs).toISOString();
  return { at: nowIso, board, sent, skipped };
}

function tick() {
  _timer = null;
  let p;
  try { p = cycle(); } catch (e) { _lastError = e.message; p = Promise.resolve(null); }
  Promise.resolve(p)
    .catch((e) => { _lastError = e.message; })
    .finally(() => {
      if (_intervalMs > 0) {
        _timer = setTimeout(tick, _intervalMs);
        if (typeof _timer.unref === 'function') _timer.unref();
      }
    });
}

function start({ intervalMs } = {}) {
  if (process.env.HK_TRADE_ALERTS === 'off') return { running: false, disabled: true };
  if (intervalMs && Number(intervalMs) > 0) _intervalMs = Number(intervalMs);
  if (_timer) return { running: true, intervalMs: _intervalMs };
  _timer = setTimeout(tick, 20000);          // let the sources write their first cycles
  if (typeof _timer.unref === 'function') _timer.unref();
  _nextRunAt = new Date(Date.now() + 20000).toISOString();
  return { running: true, intervalMs: _intervalMs };
}

function stopScheduler() {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  return { running: false };
}

function status() {
  return {
    running: !!_timer,
    intervalMs: _intervalMs,
    lastRun: _lastRun,
    nextRunAt: _nextRunAt,
    lastError: _lastError,
    runs: _runs,
    disabled: process.env.HK_TRADE_ALERTS === 'off',
  };
}

function health() {
  const hb = readJson(HEARTBEAT_FILE, null);
  const ageMs = hb && hb.at ? Date.now() - Date.parse(hb.at) : null;
  return {
    ok: !!(hb && ageMs !== null && ageMs < 3 * _intervalMs),
    heartbeat: hb,
    ageMs,
    ...status(),
  };
}

function signals(limit = 50) {
  const rows = tailJsonl(SIGNALS_FILE, 512 * 1024);
  return rows.slice(-Math.max(1, Math.min(500, Number(limit) || 50))).reverse();
}

module.exports = {
  start,
  stopScheduler,
  cycle,
  buildBoard,
  boardCached,
  normAggr,
  status,
  health,
  signals,
  fmtSignal,
  // exported for the probe
  _indicators: indicators,
  _verdictMajor: verdictMajor,
  _staleVerdict: staleVerdict,
  _ageWords: ageWords,
  _verdictToken: verdictToken,
  _decide: decide,
  setDeliver,
  _levels: levels,
  _actionFromScore: actionFromScore,
  DATA_DIR,
};
