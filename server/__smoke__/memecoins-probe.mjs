#!/usr/bin/env node
/* memecoins probe — the terminal's arithmetic and guards are measured, never
 * assumed.
 *
 * Owner, 2026-11-30: "memcoin add on to haksterai.com admin real deal for
 * trading". This pins the parts that must never drift:
 *
 *   1. normalizePair collapses a real DexScreener pair and returns null for junk
 *      — never throws on a malformed payload;
 *   2. rankPairs keeps the deepest-liquidity pair per token and sorts by 24h
 *      volume, so one token never shows twice;
 *   3. computePnl is exact on a winning and a losing position, and returns
 *      nulls (never a fake zero) when the live price is missing;
 *   4. validatePositionInput rejects a zero/negative qty, a negative entry and a
 *      missing address, and accepts a good one;
 *   5. the mounted routes are ALL owner-gated — every path is behind the gate
 *      (no public route leaks out of this module, §34).
 *
 * Pure logic only: no network, so this runs anywhere and fast.
 *
 * Run: node server/__smoke__/memecoins-probe.mjs
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const m = require('../src/memecoins.js');

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
};

console.log('memecoins-probe');

// 1. normalizePair
const raw = {
  chainId: 'solana', dexId: 'raydium', pairAddress: 'PaIr1', url: 'https://dexscreener.com/solana/PaIr1',
  baseToken: { address: 'Tok1', name: 'Doge Killer', symbol: 'DOGEK' },
  quoteToken: { symbol: 'SOL' }, priceUsd: '0.00042', priceNative: '0.0000031',
  liquidity: { usd: 51234.7 }, fdv: 900000, marketCap: 800000,
  volume: { h24: 250000, h6: 90000, h1: 12000 },
  txns: { h24: { buys: 1200, sells: 900 } },
  priceChange: { m5: 1.2, h1: -3.4, h6: 10, h24: 55.5 },
  pairCreatedAt: 1700000000000,
  info: { imageUrl: 'https://x/i.png', websites: [{ url: 'https://site' }], socials: [{ type: 'twitter' }] },
};
const n = m.normalizePair(raw);
ok('normalizePair maps price', n && n.priceUsd === 0.00042);
ok('normalizePair rounds liquidity', n && n.liquidityUsd === 51235);
ok('normalizePair keeps 24h change', n && n.chg.h24 === 55.5);
ok('normalizePair collects socials', n && n.socials.length === 1 && n.websites.length === 1);
ok('normalizePair null on junk', m.normalizePair(null) === null && m.normalizePair('x') === null);

// 2. rankPairs — same token twice keeps the deeper pair, sorted by vol
const ranked = m.rankPairs([
  { chain: 'solana', address: 'A', liquidityUsd: 10, vol24: 100 },
  { chain: 'solana', address: 'A', liquidityUsd: 99, vol24: 100 }, // deeper for A
  { chain: 'solana', address: 'B', liquidityUsd: 500, vol24: 900 }, // B leads
]);
ok('rankPairs dedupes token A to deepest', ranked.filter((p) => p.address === 'A').length === 1 && ranked.find((p) => p.address === 'A').liquidityUsd === 99);
ok('rankPairs sorts by 24h volume', ranked[0].address === 'B');

// 3. computePnl
const win = m.computePnl({ qty: 1000, entryPriceUsd: 0.001 }, 0.0015);
ok('computePnl winning value', win.valueUsd === 1.5 && win.costUsd === 1);
ok('computePnl winning pnl', win.pnlUsd === 0.5 && win.pnlPct === 50);
const lose = m.computePnl({ qty: 100, entryPriceUsd: 2 }, 1);
ok('computePnl losing pnl', lose.pnlUsd === -100 && lose.pnlPct === -50);
const noprice = m.computePnl({ qty: 100, entryPriceUsd: 2 }, null);
ok('computePnl null price -> null pnl', noprice.valueUsd === null && noprice.pnlUsd === null && noprice.costUsd === 200);

// 4. validatePositionInput
ok('reject zero qty', m.validatePositionInput({ chain: 'solana', address: 'TokenAddr1234', qty: 0, entryPriceUsd: 1 }).ok === false);
ok('reject negative entry', m.validatePositionInput({ chain: 'solana', address: 'TokenAddr1234', qty: 5, entryPriceUsd: -1 }).ok === false);
ok('reject missing address', m.validatePositionInput({ chain: 'solana', address: '', qty: 5, entryPriceUsd: 1 }).ok === false);
const good = m.validatePositionInput({ chain: 'solana', address: 'TokenAddr1234', qty: '5', entryPriceUsd: '0.01', symbol: 'X' });
ok('accept good position', good.ok === true && good.value.qty === 5 && good.value.entryPriceUsd === 0.01);

// 5. every mounted route is behind the gate
const mounted = [];
const fakeApp = {
  get: (p, ...h) => mounted.push({ p, handlers: h }),
  post: (p, ...h) => mounted.push({ p, handlers: h }),
  delete: (p, ...h) => mounted.push({ p, handlers: h }),
};
const gateSentinel = function gateProbe() {};
m.mount(fakeApp, { requireOwnerForbidden: gateSentinel });
ok('mount registers routes', mounted.length >= 12);
ok('every route carries the owner gate first', mounted.every((r) => r.handlers[0] === gateSentinel));
ok('no route path is public', mounted.every((r) => r.p.startsWith('/api/admin/memecoins/')));

// 6. the on/off switch is enforced at the routes, not just in the page
const dataRoutes = mounted.filter((r) => !r.p.startsWith('/api/admin/memecoins/state'));
ok('every data route has a switch guard', dataRoutes.length >= 10 && dataRoutes.every((r) => r.handlers.length >= 3));

// off: the guard answers 503 and never reaches the handler
const mountedOff = [];
const appOff = {
  get: (p, ...h) => mountedOff.push({ p, handlers: h }),
  post: (p, ...h) => mountedOff.push({ p, handlers: h }),
  delete: (p, ...h) => mountedOff.push({ p, handlers: h }),
};
m.mount(appOff, { requireOwnerForbidden: gateSentinel, stateOf: () => ({ enabled: false }) });
const offData = mountedOff.filter((r) => !r.p.startsWith('/api/admin/memecoins/state'));
let refused = 0, reached = 0;
for (const r of offData) {
  const guard = r.handlers[1];
  let nextCalled = false;
  let code = null, body = null;
  const res = { status(c) { code = c; return this; }, json(b) { body = b; return this; } };
  guard({}, res, () => { nextCalled = true; });
  if (code === 503 && body && body.disabled === true && !nextCalled) refused++; else reached++;
}
ok('switched off refuses every data route (503, handler never runs)', refused === offData.length && reached === 0, refused + '/' + offData.length);
const offState = mountedOff.find((r) => r.p === '/api/admin/memecoins/state');
ok('the switch route still answers while off (can be switched back on)', !!offState && offState.handlers.length === 2);

// on: the guard passes through
const appOn = [];
const fakeOn = {
  get: (p, ...h) => appOn.push({ p, handlers: h }),
  post: (p, ...h) => appOn.push({ p, handlers: h }),
  delete: (p, ...h) => appOn.push({ p, handlers: h }),
};
m.mount(fakeOn, { requireOwnerForbidden: gateSentinel, stateOf: () => ({ enabled: true }) });
const onData = appOn.filter((r) => !r.p.startsWith('/api/admin/memecoins/state'));
ok('switched on passes every data route through', onData.every((r) => { let n = false; r.handlers[1]({}, { status() { return this; }, json() { return this; } }, () => { n = true; }); return n; }));

// 7. the switch state and host reading are real readings, not guesses
ok('getState returns a boolean', typeof m.getState().enabled === 'boolean');
const h = m.hostReading();
ok('hostReading has load, cpus and mem', typeof h.load1 === 'number' && h.cpus >= 1 && h.memUsedPct >= 0 && h.memUsedPct <= 100);
ok('hostReading pressure is derived from load/cpus', h.pressure === (h.load1 / h.cpus >= 0.9));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
