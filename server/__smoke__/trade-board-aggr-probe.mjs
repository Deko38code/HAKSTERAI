#!/usr/bin/env node
// Pins the analyst slider: the conviction multiplier scales ONLY the measured
// score, never the risk or freshness gates, and 1.00x is byte-identical to the
// board the Telegram desk already sends from.
//
// Written because the sliders's one real hazard is silent scope creep: if the
// multiplier ever reached a risk cap, turning conviction up would make a thin,
// whale-controlled token look tradeable. That is the failure this probe exists
// to make impossible to ship.
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const t = require(path.join(ROOT, 'server', 'src', 'tradeAlerts.js'));

let pass = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('trade board · analyst slider probe');

// ── 1. 1.00x is the neutral board, exactly ────────────────────────────────
const neutral = t.buildBoard();
const one = t.buildBoard({ aggr: 1 });
const oneStr = t.buildBoard({ aggr: '1' });
function fingerprints(b) {
  return {
    majors: (b.majors || []).map((m) => `${m.key}|${m.action}|${m.score}`).join(';'),
    tokens: (b.tokens || []).map((m) => `${m.key}|${m.action}|${m.score}`).join(';'),
  };
}
const fn = fingerprints(neutral), f1 = fingerprints(one), fs = fingerprints(oneStr);
ok('aggr=1 majors identical to the no-argument board', fn.majors === f1.majors);
ok('aggr=1 tokens identical to the no-argument board', fn.tokens === f1.tokens);
ok('aggr="1" (query string) identical to aggr=1', f1.majors === fs.majors && f1.tokens === fs.tokens);
ok('board reports the aggr it used', one.aggr === 1, `got ${one.aggr}`);

// ── 2. the multiplier scales the measured score, nothing else ─────────────
const twice = t.buildBoard({ aggr: 2 });
const thrice = t.buildBoard({ aggr: 3 });
let scaled = 0, mismatched = 0;
for (const m of [...twice.majors, ...twice.tokens]) {
  if (m.scoreRaw == null || m.score == null || m.action === 'unknown') continue;
  scaled += 1;
  const want = Math.round(m.scoreRaw * 2 * 100) / 100;
  if (Math.abs(want - m.score) > 0.011) {
    mismatched += 1;
    if (mismatched <= 3) console.log(`     ${m.key}: measured ${m.scoreRaw} x2 -> ${m.score}, expected ${want}`);
  }
}
ok('every measured score at 2x equals measured x2', mismatched === 0, `${mismatched} of ${scaled} off`);
ok('the 2x board holds measured assets', scaled > 0, 'nothing measured — cannot prove the multiplier');

// Score must move in the same direction the score already pointed; a multiplier
// is monotonic, so it can strengthen a call but never flip its sign.
let flipped = 0;
const mapOne = new Map([...one.majors, ...one.tokens].map((m) => [m.key, m]));
for (const m of [...thrice.majors, ...thrice.tokens]) {
  const a = mapOne.get(m.key);
  if (!a || a.score == null || m.score == null || a.action === 'unknown') continue;
  if (a.score > 0 && m.score < 0) flipped += 1;
  if (a.score < 0 && m.score > 0) flipped += 1;
}
ok('a higher multiplier never flips the sign of a score', flipped === 0, `${flipped} flipped`);

// ── 3. bounds and parsing ────────────────────────────────────────────────
const cases = [
  [3.5, 3], [-2, 0.4], ['9', 3], ['0.1', 0.4], ['2.5', 2.5], ['abc', 1], ['', 1], [null, 1], [undefined, 1], [NaN, 1],
];
const bad = cases.filter(([input, want]) => t.normAggr(input) !== want);
ok('normAggr clamps to 0.4–3 and reads query strings', bad.length === 0,
  bad.map(([i, w]) => `${JSON.stringify(i)} -> ${t.normAggr(i)} (want ${w})`).join(', '));
ok('buildBoard holds the same bounds', t.buildBoard({ aggr: 99 }).aggr === 3 && t.buildBoard({ aggr: 0 }).aggr === 0.4);

// ── 4. risk gates never move with the slider ─────────────────────────────
function risked(board) {
  const hard = board.tokens.filter((x) => Array.isArray(x.risks) && x.risks.some((r) => /under \$5k|top wallet >5/i.test(r)));
  const soft = board.tokens.filter((x) => Array.isArray(x.risks) && x.risks.length > 0);
  return { hard, soft };
}
const hr = risked(thrice);
ok('a hard-risk token is never called tradable at 3x',
  hr.hard.every((x) => x.action === 'AVOID'),
  hr.hard.filter((x) => x.action !== 'AVOID').map((x) => `${x.symbol}:${x.action}`).join(', '));
ok('a token carrying any recorded risk never reaches a full BUY at 3x',
  hr.soft.every((x) => x.action !== 'BUY'),
  hr.soft.filter((x) => x.action === 'BUY').map((x) => x.symbol).join(', '));

// ── 5. the market block is arithmetic on the same rows ───────────────────
const mk = thrice.market || {};
const assets = [...thrice.majors, ...thrice.tokens];
// The board's own grouping: BUY-SMALL counts as buy and TRIM as sell, exactly
// as the tally does — the probe has to mirror it or it tests the wrong thing.
const count = (fn) => assets.filter(fn).length;
ok('analyst tally counts exactly the rows the board holds',
  mk.analyst &&
  mk.analyst.buy === count((x) => x.action === 'BUY' || x.action === 'BUY-SMALL') &&
  mk.analyst.sell === count((x) => x.action === 'SELL' || x.action === 'TRIM') &&
  mk.analyst.hold === count((x) => x.action === 'HOLD') &&
  mk.analyst.avoid === count((x) => x.action === 'AVOID') &&
  mk.analyst.unknown === count((x) => x.action === 'unknown') &&
  mk.analyst.buy + mk.analyst.sell + mk.analyst.hold + mk.analyst.avoid + mk.analyst.unknown === assets.length,
  JSON.stringify(mk.analyst));
const breadthTotal = mk.breadth ? (mk.breadth.up + mk.breadth.flat + mk.breadth.down) : -1;
ok('breadth accounts for every major, measured or not',
  mk.breadth && breadthTotal + mk.breadth.unmeasured === thrice.majors.length &&
  mk.breadth.universe === thrice.majors.length,
  mk.breadth ? `${breadthTotal} + ${mk.breadth.unmeasured} vs ${thrice.majors.length}` : 'missing');
ok('bias is one of the four measured words',
  ['bullish', 'bearish', 'mixed', 'unmeasured'].includes(mk.bias), String(mk.bias));
ok('the index carries real points in time order',
  Array.isArray(mk.index) && mk.index.length >= 2 &&
  mk.index.every((p, i) => i === 0 || Date.parse(p.t) >= Date.parse(mk.index[i - 1].t)),
  mk.index ? `${mk.index.length} points` : 'missing');
ok('sources report counts, not a claim', thrice.sources &&
  thrice.sources.majorsCycles >= 0 && thrice.sources.tokenRows >= 0 && typeof thrice.sources.stale === 'object');

// ── 6. the cache never serves a different conviction ─────────────────────
const c1 = t.boardCached(1);
const c2 = t.boardCached('2');
ok('boardCached keys on the multiplier', c1.aggr === 1 && c2.aggr === 2);
ok('boardCached repeats are the same object while warm', t.boardCached(1) === c1);

console.log('');
if (failures.length) {
  console.log(`FAIL — ${pass} passed, ${failures.length} failed`);
  for (const f of failures) console.log('  · ' + f);
  process.exit(1);
}
console.log(`OK — ${pass}/${pass} checks passed`);
