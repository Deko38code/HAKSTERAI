#!/usr/bin/env node
'use strict';
/*
 * trade-paper.cjs — venue-neutral paper-trading engine over the bots' own recordings.
 *
 * What it is: a decision ledger. It reads the sentinel's append-only snapshots, derives the
 * entry/exit features that were actually measured to matter, applies hard risk caps, and
 * records what it WOULD have bought or sold at the recorded price.
 *
 * What it is NOT: it has no keys, no signing, no network calls and no order path. It cannot
 * move money. Live execution is a separate, owner-approved change (CLAUDE.md §15, §49).
 *
 * Read-only over bot data. Writes only server/data/trading/.
 *
 *   node scripts/trade-paper.cjs             run one pass, write ledger + state
 *   node scripts/trade-paper.cjs --dry-run   show decisions, write nothing
 *   node scripts/trade-paper.cjs --json      machine output
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const KB = path.join(ROOT, 'server', 'data', 'kimchi-bot');
const TD = path.join(ROOT, 'server', 'data', 'trading');
const F = {
  token: path.join(KB, 'snapshots.jsonl'),
  tokenEvents: path.join(KB, 'events.jsonl'),
  coins: path.join(KB, 'coins', 'snapshots.jsonl'),
  holders: path.join(KB, 'holders-cache.json'),
  state: path.join(TD, 'state.json'),
  policy: path.join(TD, 'policy.json'),
  ledger: path.join(TD, 'paper-fills.jsonl'),
};

// Conservative by default. Every cap is a hard gate, not a suggestion.
const DEFAULT_POLICY = {
  perTradeUsd: 50,
  maxOpen: 3,
  dailyLossUsd: 100,
  cooldownMin: 30,
  holderCapTop1Pct: 60,
  requireConcentration: true,
  memes: { takeProfitPct: 30, stopLossPct: 15, maxHoldHours: 24 },
  majors: { takeProfitPct: 12, stopLossPct: 8, maxHoldHours: 48 },
  whitelist: [], // empty = any symbol with enough recorded history is eligible
};

// The coin feed carries the same asset under two ids, and carries wrapped/staked copies of an
// asset it also lists natively. Left alone that opens two positions on one asset, so one leg
// would be invisible risk. True duplicates are merged onto the longer series; derivatives and
// stablecoins are gated out with the reason stated rather than silently dropped.
const ALIAS = { binancecoin: 'binance-coin', ripple: 'xrp' };
const DERIVATIVE = new Set([
  'wrapped-bitcoin', 'coinbase-wrapped-btc',
  'lido-staked-ether', 'wrapped-beacon-eth', 'wrapped-liquid-staked-ether-20',
]);
const STABLE = new Set(['tether', 'usd-coin', 'usds', 'ethena-usde']);

const HOUR = 3600e3;
// Real ROUND-TRIP cost, measured 2026-12-04: a meme buy->sell on KIMCHI cost 1.427% all-in
// (0.2% Jupiter fee + 1.65% price impact); a major pays a 0.60% taker on each of two legs.
// Neither leg is an executed fill — both prices are sentinel-recorded — so realized P&L is
// charged both legs rather than exit only, or the win count would overstate net performance.
const ROUND_TRIP_COST_PCT = { meme: 1.43, major: 1.20 };
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (v) => (Number.isFinite(v) ? v : null);

function readJsonl(file, limitBytes) {
  const out = [];
  let buf;
  try {
    const st = fs.statSync(file);
    const start = limitBytes && st.size > limitBytes ? st.size - limitBytes : 0;
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
  } catch {
    return out;
  }
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a half-written last line is normal on an append-only log */
    }
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// ---- series -------------------------------------------------------------------------------

function tokenSeries(rows) {
  const s = [];
  for (const r of rows) {
    const m = r && r.market;
    if (!m || !Number.isFinite(m.priceUsd)) continue;
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    s.push({
      t,
      price: m.priceUsd,
      liq: Number.isFinite(m.mainLiqUsd) ? m.mainLiqUsd : null,
      vol24: Number.isFinite(m.vol24Usd) ? m.vol24Usd : null,
      buys: m.buys24,
      sells: m.sells24,
      txh: r.cadence && Number.isFinite(r.cadence.txPerHour) ? r.cadence.txPerHour : null,
      vaultTokens: Array.isArray(r.accounts)
        ? (r.accounts.find((a) => /vault/i.test(a.label || '')) || {}).token
        : null,
      address: r.address || null,
      label: r.label || null,
    });
  }
  return s.sort((a, b) => a.t - b.t);
}

function coinSeries(rows) {
  const byId = new Map();
  for (const r of rows) {
    const t = Date.parse(r && r.at);
    if (!Number.isFinite(t) || !Array.isArray(r.coins)) continue;
    for (const c of r.coins) {
      if (!c || !c.id || !Number.isFinite(c.priceUsd)) continue;
      if (!byId.has(c.id)) byId.set(c.id, []);
      byId.get(c.id).push({
        t,
        price: c.priceUsd,
        vol24: Number.isFinite(c.volume24Usd) ? c.volume24Usd : null,
        rank: c.rank,
        chg24: c.chg24Pct,
      });
    }
  }
  for (const a of byId.values()) a.sort((x, y) => x.t - y.t);
  return byId;
}

// value of the newest point at or before t - hours
function atOrBefore(series, t, hours) {
  const target = t - hours * HOUR;
  let lo = 0;
  let hi = series.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].t <= target) {
      best = series[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

function features(series, windowHours) {
  const last = series[series.length - 1];
  const win = series.filter((p) => p.t >= last.t - windowHours * HOUR);
  const prices = win.map((p) => p.price).filter(Number.isFinite);
  if (prices.length < 8) return null;
  const hi = Math.max(...prices);
  const lo = Math.min(...prices);
  const rangePos = hi > lo ? ((last.price - lo) / (hi - lo)) * 100 : 50;
  const p6 = atOrBefore(series, last.t, 6);
  const mom6 = p6 && p6.price ? (last.price / p6.price - 1) * 100 : null;
  const v3 = atOrBefore(series, last.t, 3);
  const volTrend3h = v3 && v3.vol24 && last.vol24 ? (last.vol24 / v3.vol24 - 1) * 100 : null;
  const l24 = atOrBefore(series, last.t, 24);
  const liqTrend24 = l24 && l24.liq && last.liq ? (last.liq / l24.liq - 1) * 100 : null;
  const r3 = atOrBefore(series, last.t, 3);
  const rankDelta = r3 && r3.rank && last.rank ? r3.rank - last.rank : null; // >0 = improving
  const bursts = win.map((p) => p.txh).filter(Number.isFinite);
  const medTx = median(bursts);
  const burst = medTx && last.txh ? last.txh / medTx : null;
  const vault = win.map((p) => p.vaultTokens).filter((v) => Number.isFinite(v));
  const vaultDelta = vault.length > 1 ? vault[vault.length - 1] - vault[0] : null;
  return {
    at: new Date(last.t).toISOString(),
    price: last.price,
    points: prices.length,
    rangePos: pct(rangePos),
    mom6: pct(mom6),
    volTrend3h: pct(volTrend3h),
    liqTrend24: pct(liqTrend24),
    rankDelta: pct(rankDelta),
    burst: pct(burst),
    vaultDelta: pct(vaultDelta),
    liqUsd: last.liq,
    vol24Usd: last.vol24,
    txPerHour: last.txh,
    address: last.address,
  };
}

// ---- decisions ----------------------------------------------------------------------------

function majorEntry(f, pol) {
  const no = [];
  if (f.rangePos === null) return { ok: false, why: 'too little history' };
  if (f.rangePos > 35) no.push(`range ${f.rangePos.toFixed(0)}% > 35%`);
  if (f.mom6 === null || f.mom6 > 1) no.push(`6h momentum ${f.mom6 === null ? 'n/a' : f.mom6.toFixed(1) + '%'} > +1%`);
  if (f.volTrend3h === null || f.volTrend3h < 5) no.push(`volume 3h trend ${f.volTrend3h === null ? 'n/a' : f.volTrend3h.toFixed(1) + '%'} < +5%`);
  if (f.rankDelta !== null && f.rankDelta < -3) no.push('rank falling');
  return no.length ? { ok: false, why: no.join('; ') } : { ok: true, why: 'washed-out entry with rising participation' };
}

function memeEntry(f, pol, conc) {
  const no = [];
  if (f.rangePos === null) return { ok: false, why: 'too little history' };
  if (pol.requireConcentration && (!conc || !Number.isFinite(conc.top1Pct))) {
    no.push('holder concentration unknown');
  } else if (conc && Number.isFinite(conc.top1Pct) && conc.top1Pct > pol.holderCapTop1Pct) {
    no.push(`top-1 holder ${conc.top1Pct.toFixed(1)}% > cap ${pol.holderCapTop1Pct}%`);
  }
  if (f.rangePos > 30) no.push(`range ${f.rangePos.toFixed(0)}% > 30%`);
  if (f.mom6 === null || f.mom6 > 2) no.push(`6h momentum ${f.mom6 === null ? 'n/a' : f.mom6.toFixed(1) + '%'} > +2%`);
  if (f.liqTrend24 !== null && f.liqTrend24 < -15) no.push(`liquidity ${f.liqTrend24.toFixed(1)}% in 24h`);
  if (f.burst !== null && f.burst > 4) no.push(`cadence burst ${f.burst.toFixed(1)}x median`);
  return no.length ? { ok: false, why: no.join('; ') } : { ok: true, why: 'washed-out meme entry inside holder cap' };
}

function exitFor(pos, f, pol) {
  const kind = pos.kind === 'meme' ? pol.memes : pol.majors;
  const pnlPct = (f.price / pos.entryPrice - 1) * 100;
  const heldHours = (Date.parse(f.at) - Date.parse(pos.entryAt)) / HOUR;
  if (pnlPct >= kind.takeProfitPct) return { close: true, pnlPct, heldHours, why: `take profit ${pnlPct.toFixed(1)}%` };
  if (pnlPct <= -kind.stopLossPct) return { close: true, pnlPct, heldHours, why: `stop loss ${pnlPct.toFixed(1)}%` };
  if (heldHours >= kind.maxHoldHours) return { close: true, pnlPct, heldHours, why: `max hold ${heldHours.toFixed(1)}h` };
  if (pos.kind === 'meme' && f.burst !== null && f.burst > 8) return { close: true, pnlPct, heldHours, why: `blowoff cadence ${f.burst.toFixed(1)}x` };
  if (pos.kind === 'major' && f.mom6 !== null && f.mom6 > 20) return { close: true, pnlPct, heldHours, why: `overheated 6h ${f.mom6.toFixed(1)}%` };
  return { close: false, pnlPct, heldHours };
}

// ---- run ----------------------------------------------------------------------------------

function run(opts = {}) {
  const pol = { ...DEFAULT_POLICY, ...readJson(F.policy, {}) };
  const state = readJson(F.state, { open: {}, realizedUsd: 0, closed: 0, wins: 0, lastEntryAt: {} });
  const holders = readJson(F.holders, {});
  const tokenRows = readJsonl(F.token, 12 * 1024 * 1024);
  const coinRows = readJsonl(F.coins, 12 * 1024 * 1024);
  const tk = tokenSeries(tokenRows);
  const majors = coinSeries(coinRows);
  const now = new Date().toISOString();

  // One meme lane per WATCHED TOKEN, not one lane for the whole file. The sentinel now records
  // several tokens (docs/trading/watchlist-expansion-spec.md); reading the file as a single
  // series would interleave six price paths and mislabel every row as KIMCHI.
  const tkByMint = new Map();
  for (const p of tk) {
    if (!p.address) continue;
    if (!tkByMint.has(p.address)) tkByMint.set(p.address, []);
    tkByMint.get(p.address).push(p);
  }
  const concByMint = {};
  for (const [mint, c] of Object.entries(holders)) concByMint[mint] = c;

  const candidates = [];
  const preBlocked = [];
  const memeLanes = [];
  for (const [mint, series] of tkByMint) {
    const f = features(series, 24);
    if (!f) continue;
    const label = series[series.length - 1].label || mint.slice(0, 6);
    f.symbol = label;
    const conc = concByMint[mint] || null;
    memeLanes.push({ sym: label, mint, f, conc });
    candidates.push({ sym: label, kind: 'meme', f, conc });
  }
  const tf = memeLanes.length === 1 ? memeLanes[0].f : null; // kept for the single-token views below

  // collapse a duplicate id onto the series with more history
  const canonical = new Map();
  for (const [id, series] of majors) {
    const key = ALIAS[id] || id;
    const prev = canonical.get(key);
    if (!prev || series.length > prev.length) canonical.set(key, series);
  }
  for (const [id, series] of majors) {
    if (DERIVATIVE.has(id)) {
      preBlocked.push({ sym: id, kind: 'major', why: 'wrapped/staked derivative of a listed asset' });
      continue;
    }
    if (STABLE.has(id)) {
      preBlocked.push({ sym: id, kind: 'major', why: 'stablecoin — no directional edge' });
      continue;
    }
    const key = ALIAS[id] || id;
    if (canonical.get(key) !== series) continue; // duplicate id, longer series already used
    const f = features(series, 24);
    if (f) candidates.push({ sym: key, kind: 'major', f, conc: null });
  }

  // ---- exits first: risk is released before it is added
  const fills = [];
  for (const [sym, pos] of Object.entries(state.open)) {
    const c = candidates.find((x) => x.sym === sym);
    if (!c) continue;
    const ex = exitFor(pos, c.f, pol);
    if (!ex.close) continue;
    const costPct = ROUND_TRIP_COST_PCT[pos.kind] ?? ROUND_TRIP_COST_PCT.major;
    const netPct = ex.pnlPct - costPct;
    const pnlUsd = pos.sizeUsd * (netPct / 100);
    state.realizedUsd += pnlUsd;
    state.closed += 1;
    if (pnlUsd > 0) state.wins += 1;
    fills.push({
      at: now, sym, side: 'sell', kind: pos.kind, priceUsd: c.f.price,
      sizeUsd: pos.sizeUsd * (1 + ex.pnlPct / 100), pnlUsd, pnlPct: netPct,
      grossPct: ex.pnlPct, costPct,
      reason: ex.why, entryAt: pos.entryAt, entryPrice: pos.entryPrice,
    });
    delete state.open[sym];
  }

  // ---- daily loss brake
  const dayStart = Date.parse(now) - (Date.parse(now) % 86400e3);
  const todayRealized = fills
    .filter((x) => Date.parse(x.at) >= dayStart && x.pnlUsd < 0)
    .reduce((a, x) => a + x.pnlUsd, 0);
  const lossBreached = todayRealized <= -Math.abs(pol.dailyLossUsd);

  // ---- entries
  const blocked = [...preBlocked];
  const opened = [];
  for (const c of candidates) {
    if (state.open[c.sym]) continue;
    if (pol.whitelist.length && !pol.whitelist.includes(c.sym)) {
      blocked.push({ sym: c.sym, kind: c.kind, why: 'not whitelisted' });
      continue;
    }
    if (Object.keys(state.open).length >= pol.maxOpen) {
      blocked.push({ sym: c.sym, kind: c.kind, why: `max open (${pol.maxOpen})` });
      continue;
    }
    if (lossBreached) {
      blocked.push({ sym: c.sym, kind: c.kind, why: `daily loss cap $${pol.dailyLossUsd}` });
      continue;
    }
    const lastAt = state.lastEntryAt[c.sym];
    if (lastAt && (Date.parse(now) - Date.parse(lastAt)) / 60000 < pol.cooldownMin) {
      blocked.push({ sym: c.sym, kind: c.kind, why: `cooldown ${pol.cooldownMin}m` });
      continue;
    }
    const d = c.kind === 'meme' ? memeEntry(c.f, pol, c.conc) : majorEntry(c.f, pol);
    if (!d.ok) {
      blocked.push({ sym: c.sym, kind: c.kind, why: d.why });
      continue;
    }
    const pos = {
      kind: c.kind, entryAt: now, entryPrice: c.f.price, sizeUsd: pol.perTradeUsd,
      qty: pol.perTradeUsd / c.f.price, reason: d.why,
      features: {
        rangePos: c.f.rangePos, mom6: c.f.mom6, volTrend3h: c.f.volTrend3h,
        liqTrend24: c.f.liqTrend24, burst: c.f.burst, top1Pct: c.conc ? c.conc.top1Pct : null,
      },
    };
    state.open[c.sym] = pos;
    state.lastEntryAt[c.sym] = now;
    opened.push({ sym: c.sym, kind: c.kind, priceUsd: c.f.price, sizeUsd: pol.perTradeUsd, why: d.why });
    fills.push({ at: now, sym: c.sym, side: 'buy', kind: c.kind, priceUsd: c.f.price, sizeUsd: pol.perTradeUsd, qty: pos.qty, reason: d.why, features: pos.features });
  }

  // ---- marks
  const marks = Object.entries(state.open).map(([sym, pos]) => {
    const c = candidates.find((x) => x.sym === sym);
    const price = c ? c.f.price : pos.entryPrice;
    return { sym, kind: pos.kind, entryPrice: pos.entryPrice, price, pnlPct: (price / pos.entryPrice - 1) * 100, sizeUsd: pos.sizeUsd, openSince: pos.entryAt };
  });

  const result = {
    at: now, policy: { perTradeUsd: pol.perTradeUsd, maxOpen: pol.maxOpen, dailyLossUsd: pol.dailyLossUsd, holderCapTop1Pct: pol.holderCapTop1Pct },
    universe: { meme: memeLanes.length, majors: majors.size, tokenPoints: tk.length, coinPoints: coinRows.length },
    concentration: memeLanes.length
      ? Object.fromEntries(memeLanes.map((l) => [l.sym, l.conc ? { top1Pct: l.conc.top1Pct, top10Pct: l.conc.top10Pct, top1PctExPool: l.conc.top1PctExPool } : null]))
      : null,
    fills, opened, blocked, marks,
    realizedUsd: state.realizedUsd, closed: state.closed, wins: state.wins,
    openCount: Object.keys(state.open).length, lossBreached,
  };

  if (!opts.dryRun) {
    fs.mkdirSync(TD, { recursive: true });
    if (!fs.existsSync(F.policy)) fs.writeFileSync(F.policy, JSON.stringify(DEFAULT_POLICY, null, 2) + '\n');
    if (fills.length) fs.appendFileSync(F.ledger, fills.map((x) => JSON.stringify(x)).join('\n') + '\n');
    state.updatedAt = now;
    fs.writeFileSync(F.state, JSON.stringify(state, null, 2) + '\n');
  }
  return result;
}

function report(r) {
  const t = [];
  t.push(`Paper pass ${r.at} — ${r.openCount} open · realized $${r.realizedUsd.toFixed(2)} · ${r.closed} closed / ${r.wins} won`);
  t.push(`Universe: ${r.universe.majors} majors (${r.universe.coinPoints} cycles) · meme ${r.universe.meme} (${r.universe.tokenPoints} cycles)`);
  if (r.concentration) {
    for (const [sym, c] of Object.entries(r.concentration)) {
      t.push(c ? `${sym} holders: top-1 ${c.top1Pct}% (ex-LP ${c.top1PctExPool}%) · top-10 ${c.top10Pct}%` : `${sym} holders: unknown`);
    }
  }
  if (r.fills.length) {
    t.push('');
    t.push('Fills');
    for (const f of r.fills) {
      const pnl = f.side === 'sell' ? ` → ${f.pnlPct >= 0 ? '+' : ''}${f.pnlPct.toFixed(1)}% ($${f.pnlUsd.toFixed(2)})` : '';
      t.push(`  ${f.side.padEnd(4)} ${f.sym.padEnd(12)} $${f.priceUsd.toPrecision(6)} · $${f.sizeUsd.toFixed(2)}${pnl} · ${f.reason}`);
    }
  } else t.push('\nFills: none');
  if (r.marks.length) {
    t.push('');
    t.push('Open');
    for (const m of r.marks) t.push(`  ${m.sym.padEnd(12)} ${m.pnlPct >= 0 ? '+' : ''}${m.pnlPct.toFixed(2)}% · $${m.sizeUsd.toFixed(2)} · since ${m.openSince}`);
  }
  t.push('');
  t.push(`Gated out (${r.blocked.length})`);
  const top = r.blocked.slice(0, 12);
  for (const b of top) t.push(`  ${b.sym.padEnd(14)} ${b.why}`);
  if (r.blocked.length > top.length) t.push(`  … ${r.blocked.length - top.length} more`);
  if (r.lossBreached) t.push('\n⚠ Daily loss cap reached — no new entries until the window rolls.');
  t.push('\nPaper only: no key, no signature, no order. Live execution is an owner-approved change.');
  return t.join('\n');
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const r = run({ dryRun: args.includes('--dry-run') });
  if (args.includes('--json')) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else process.stdout.write(report(r) + '\n');
}

module.exports = { run, features, tokenSeries, coinSeries, DEFAULT_POLICY };
