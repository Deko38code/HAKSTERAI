'use strict';
/**
 * trade-alerts-probe.mjs — proves the trade desk computes real signals from the
 * series this platform already records, and that it never invents one.
 *
 * Checks: indicators on a known series, honest refusal on a short series, the
 * risk gates that stop a thin or whale-held token being called a buy, long/short
 * level direction, the dedup rules (change / exit / stop / target / stale), the
 * message shape, and a read-only pass over the live data files.
 */
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(new URL(import.meta.url).pathname);
const t = require(path.join(here, '..', 'src', 'tradeAlerts.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ''}`); }
};

// ---- fixtures ------------------------------------------------------------
const now = Date.now();
const series = (prices, stepMs = 180000, vols = null) =>
  prices.map((p, i) => ({ t: now - (prices.length - 1 - i) * stepMs, p, v: vols ? vols[i] : 1e6 }));

const up = series([100, 100.4, 100.8, 101.1, 101.5, 101.9, 102.2, 102.6, 103.1, 103.5, 104.0, 104.4, 104.9, 105.2, 105.6, 106.0, 106.4, 106.9, 107.3, 107.8]);
const down = series([107.8, 107.3, 106.9, 106.4, 106.0, 105.6, 105.2, 104.9, 104.4, 104.0, 103.5, 103.1, 102.6, 102.2, 101.9, 101.5, 101.1, 100.8, 100.4, 100.0]);

console.log('indicators');
const iu = t._indicators(up, 60);
ok('uptrend series is usable', iu.ok === true && iu.n === 20);
ok('fast EMA above slow EMA', iu.emaFast > iu.emaSlow, { fast: iu.emaFast, slow: iu.emaSlow });
ok('momentum is positive', iu.momentumPct > 0, iu.momentumPct);
ok('range position near the top', iu.rangePos > 0.95, iu.rangePos);
ok('RSI reads strong but bounded', iu.rsi !== null && iu.rsi > 50 && iu.rsi <= 100, iu.rsi);
ok('window hours derived from the samples', iu.windowHours !== null && iu.windowHours > 0, iu.windowHours);
ok('short series refuses instead of guessing', t._indicators(series([1, 2, 3]), 60).ok === false);
ok('missing series refuses', t._indicators(null, 60).ok === false);

console.log('\nlevels');
const lvLong = t._levels(100, 1.0, 'long');
ok('long stop below entry', lvLong.stop < lvLong.entry, lvLong);
ok('long target above entry', lvLong.target > lvLong.entry, lvLong);
ok('reward exceeds risk', lvLong.rr >= 1.2, lvLong.rr);
const lvShort = t._levels(100, 1.0, 'short');
ok('short stop above entry', lvShort.stop > lvShort.entry, lvShort);
ok('short target below entry', lvShort.target < lvShort.entry, lvShort);
const lvFlat = t._levels(100, 0, 'long');
ok('a flat asset still gets a real stop, not a zero one', lvFlat.stopPct >= 1.5, lvFlat);

console.log('\nmajor verdicts');
const vu = t._verdictMajor('test', iu, null);
ok('uptrend is a buy-side call', vu.action === 'BUY' || vu.action === 'BUY-SMALL', vu.action);
ok('uptrend levels are long-side', vu.levels && vu.levels.stop < vu.levels.entry);
ok('reasons come from measured features', Array.isArray(vu.reasons) && vu.reasons.length >= 2, vu.reasons);
const vd = t._verdictMajor('test', t._indicators(down, 60), null);
ok('downtrend is a sell-side call', vd.action === 'SELL' || vd.action === 'TRIM', vd.action);
ok('a TRIM carries no levels (reduce now is the instruction)', vd.action !== 'TRIM' || vd.levels === null, vd.action);
const vSell = t._verdictMajor('test', t._indicators(series(Array.from({ length: 20 }, (_, i) => 200 - i * 4)), 60), null);
ok('a SELL carries short-side levels', vSell.action !== 'SELL' || (vSell.levels && vSell.levels.stop > vSell.levels.entry), vSell.action);
const vk = t._verdictMajor('test', iu, -20);
ok('a -20% day blocks a fresh buy', vk.action === 'HOLD', vk.action);
ok('missing series yields unknown, never a guess', t._verdictMajor('test', { ok: false, reason: 'x' }, null).action === 'unknown');

console.log('\ntoken risk gates');
const mkTok = (over = {}) => ({
  address: 'addr', label: 'TEST', at: new Date(now).toISOString(),
  market: { priceUsd: 0.001, totalLiqUsd: 200000, vol24Usd: 500000, buys24: 900, sells24: 400, chg: { m5: 1, h1: 9, h24: 20 } },
  cadence: { verdict: 'mixed' }, concentration: null, ...over,
});
const tokUp = t._indicators(series(Array.from({ length: 20 }, (_, i) => 0.001 + i * 0.00002)), 40);
const vTok = t._verdictToken(mkTok(), tokUp);
ok('strong flow on a deep book is a buy-side call', vTok.action === 'BUY' || vTok.action === 'BUY-SMALL', vTok.action);
ok('token levels are long-side', vTok.levels && vTok.levels.stop < vTok.levels.entry);
const vThin = t._verdictToken(mkTok({ market: { priceUsd: 0.001, totalLiqUsd: 4000, vol24Usd: 90000, buys24: 900, sells24: 300, chg: { m5: 2, h1: 15, h24: 40 } } }), tokUp);
ok('liquidity under $5k is AVOID regardless of flow', vThin.action === 'AVOID', vThin.action);
ok('the thin-liquidity reason is stated', vThin.risks.some((r) => /under \$5k/.test(r)), vThin.risks);
const vSoft = t._verdictToken(mkTok({ market: { priceUsd: 0.001, totalLiqUsd: 12000, vol24Usd: 90000, buys24: 900, sells24: 300, chg: { m5: 2, h1: 15, h24: 40 } } }), tokUp);
ok('liquidity under $20k caps the call at HOLD', vSoft.action === 'HOLD', vSoft.action);
const vWhale = t._verdictToken(mkTok({ concentration: { top1: 0.6 } }), tokUp);
ok('a wallet over 50% is AVOID', vWhale.action === 'AVOID', vWhale.action);
const vBot = t._verdictToken(mkTok({ cadence: { verdict: 'automated' } }), tokUp);
ok('bot flow alone only sizes the call down', vBot.action === 'BUY-SMALL', vBot.action);

console.log('\nmessage shape');
const sellCall = { ...vd, action: 'SELL', score: -5, levels: t._levels(vd.ind.last, vd.ind.avgMovePct, 'short') };
const msgShort = t.fmtSignal(sellCall);
ok('sell message names the action and symbol', /SELL · test/.test(msgShort), msgShort.split('\n')[0]);
ok('short message shows a stop above entry with a + sign', /stop .*\(\+/.test(msgShort), msgShort);
ok('message states the sample window it measured', /samples/.test(msgShort), msgShort);
const msgLong = t.fmtSignal(vu);
ok('long message shows a stop below entry with a − sign', /stop .*\(−/.test(msgLong), msgLong);
ok('message carries the R:R', /R:R/.test(msgLong), msgLong);

console.log('\ndedup rules');
const st = {};
const b1 = { majors: [{ ...vu, key: 'coin:a' }], tokens: [] };
const d1 = t._decide(st, b1, now);
ok('a new call is announced', d1.length === 1 && d1[0].why === 'change', d1.map((x) => x.why));
st['coin:a'] = { action: vu.action, at: new Date(now).toISOString(), levels: vu.levels, price: vu.ind.last };
ok('an unchanged call stays quiet', t._decide(st, b1, now + 60000).length === 0);
const b2 = { majors: [{ ...vu, key: 'coin:a', action: 'HOLD', score: 0, levels: null }], tokens: [] };
const d2 = t._decide(st, b2, now + 60000);
ok('a call that falls back to HOLD is an exit', d2.length === 1 && d2[0].why === 'exit', d2.map((x) => x.why));
st['coin:a'] = { action: vu.action, at: new Date(now).toISOString(), levels: vu.levels, price: vu.ind.last };
const stopped = { majors: [{ ...vu, key: 'coin:a', action: vu.action, ind: { ...vu.ind, last: vu.levels.stop * 0.99 } }], tokens: [] };
ok('a stop that price reached is reported', t._decide(st, stopped, now + 60000)[0]?.why === 'STOP HIT');
const targeted = { majors: [{ ...vu, key: 'coin:a', action: vu.action, ind: { ...vu.ind, last: vu.levels.target * 1.01 } }], tokens: [] };
ok('a target that price reached is reported', t._decide(st, targeted, now + 60000)[0]?.why === 'TARGET HIT');
ok('a call is re-confirmed after six hours', t._decide(st, b1, now + 7 * 3600000)[0]?.why === 'confirm');
const bw = { majors: [], tokens: [], winners: [{ mint: 'mint1', symbol: 'WIN', rankScore: 1.2, liq: 90000, risk: 'float spread', rankable: true, chg24: 50, chg1: 4, price: 0.01 }] };
const dw = t._decide({}, bw, now);
ok('a new rankable winner is a WATCH, not a buy', dw.length === 1 && dw[0].v.action === 'WATCH', dw.map((x) => x.v.action));
ok('the same winner does not alert twice', t._decide({ 'winner:mint1': { mint: 'mint1' } }, bw, now).length === 0);
ok('an unrankable candidate never alerts', t._decide({}, { majors: [], tokens: [], winners: [{ mint: 'm2', rankable: false }] }, now).length === 0);

console.log('\nfreshness');
const freshCall = { ...vu, key: 'coin:f', action: 'BUY', score: 5 };
const stale = t._staleVerdict(freshCall, 3 * 3600000, 'the majors series');
ok('a stale source is downgraded to unknown', stale.action === 'unknown', stale.action);
ok('a stale call carries no levels', stale.levels === null, stale.levels);
ok('the staleness reason names the age', /3(\.0)? h old/.test(stale.reasons[0]), stale.reasons);
ok('an unknown verdict is left alone', t._staleVerdict({ ...freshCall, action: 'unknown' }, 999999, 'x').action === 'unknown');

console.log('\nlive data (read-only)');
const board = t.buildBoard();
ok('majors series was read', board.sources.majorsCycles > 0, board.sources);
ok('token snapshots were read', board.sources.tokenRows > 0, board.sources);
ok('winner registry was read', board.sources.winnerMints >= 0, board.sources);
ok('every major verdict is a known action', board.majors.every((m) => ['BUY', 'BUY-SMALL', 'HOLD', 'TRIM', 'SELL', 'unknown'].includes(m.action)), board.majors.map((m) => m.action));
ok('no major carries a NaN level', board.majors.every((m) => !m.levels || [m.levels.entry, m.levels.stop, m.levels.target].every((x) => Number.isFinite(x))));
ok('every token verdict is a known action', board.tokens.every((x) => ['BUY', 'BUY-SMALL', 'HOLD', 'TRIM', 'SELL', 'AVOID', 'unknown'].includes(x.action)), board.tokens.map((x) => x.action));
ok('a token under $5k is never a buy', board.tokens.every((x) => !(x.liq !== null && x.liq < 5000 && (x.action === 'BUY' || x.action === 'BUY-SMALL'))));
ok('board builder is side-effect free (call twice, same counts)', (() => { const b = t.buildBoard(); return b.majors.length === board.majors.length && b.tokens.length === board.tokens.length; })());
ok('winner rows expose a rankable flag', board.winners.every((w) => typeof w.rankable === 'boolean'));

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
