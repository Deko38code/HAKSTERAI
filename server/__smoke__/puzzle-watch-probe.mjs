#!/usr/bin/env node
/**
 * puzzle-watch-probe.mjs — pins the "found BTC" sentinel's decision logic without
 * waiting for a real chain spend. It feeds the pure classifier fabricated prev/live
 * pairs and asserts exactly which transitions alert, which stay quiet, and that the
 * cheapness line is the stated 2^CHEAP_LOG2.
 *
 * Run: node server/__smoke__/puzzle-watch-probe.mjs
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const pw = require('../src/puzzleWatch.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};
const kinds = (evs) => evs.map((e) => e.kind).sort();

const cheapLog2 = pw.CHEAP_LOG2;
console.log(`\npuzzle-watch probe (CHEAP_LOG2 = ${cheapLog2})\n`);

// ── cheapness math ────────────────────────────────────────────────────────────
const c71exp = pw._cheapness(71, true);   // exposed #71 → 2^36 kangaroo
const c71hid = pw._cheapness(71, false);  // unspent #71 → 2^70 brute force
const c140 = pw._cheapness(140, true);    // exposed #140 → 2^70.5 (not cheap)
const c89 = pw._cheapness(89, true);      // boundary-ish
ok('#71 exposed is kangaroo ~2^36 and cheap', c71exp.attack === 'kangaroo' && c71exp.opsLog2 === 36 && c71exp.cheap === true, JSON.stringify(c71exp));
ok('#71 unspent is brute-force 2^70 and not a kangaroo', c71hid.attack === 'brute-force' && c71hid.opsLog2 === 70 && c71hid.cheap === false, JSON.stringify(c71hid));
ok('#140 exposed is 2^70.5 and NOT cheap', c140.opsLog2 === 70.5 && c140.cheap === false, JSON.stringify(c140));
ok('cheapness threshold is inclusive at CHEAP_LOG2', pw._cheapness(2 * (cheapLog2 - 1) + 1, true).cheap === true);

// ── transition: a never-spent low puzzle SPENDS → critical cheap alert ─────────
const row71 = { puzzle: 71, address: '1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU', btc: 7.10198116 };
const prevHidden = { puzzle: 71, exposed: false, fundedSat: 710198116, spentSat: 0, balanceSat: 710198116 };
const liveExposed = { exposed: true, fundedSat: 710198116, spentSat: 1, balanceSat: 710198115 };
let evs = pw._classify(prevHidden, row71, liveExposed, false);
ok('#71 unspent→spent emits exposed-cheap (critical)', kinds(evs).includes('exposed-cheap') && evs.find((e) => e.kind === 'exposed-cheap').severity === 'critical', JSON.stringify(evs));

// ── transition: a high puzzle exposes → informational, NOT cheap ───────────────
const row140 = { puzzle: 140, address: 'x', btc: 1 };
const prevHidden140 = { puzzle: 140, exposed: false, fundedSat: 1e8, spentSat: 0, balanceSat: 1e8 };
evs = pw._classify(prevHidden140, row140, { exposed: true, fundedSat: 1e8, spentSat: 1, balanceSat: 1e8 - 1 }, false);
ok('#140 unspent→spent emits "exposed" (info), never exposed-cheap', kinds(evs).includes('exposed') && !kinds(evs).includes('exposed-cheap') && evs.find((e) => e.kind === 'exposed').severity === 'info', JSON.stringify(evs));

// ── no change → no alert ──────────────────────────────────────────────────────
evs = pw._classify(prevHidden, row71, { exposed: false, fundedSat: 710198116, spentSat: 0, balanceSat: 710198116 }, false);
ok('unchanged address emits nothing', evs.length === 0, JSON.stringify(evs));

// ── funding an address → info ─────────────────────────────────────────────────
evs = pw._classify(prevHidden, row71, { exposed: false, fundedSat: 720000000, spentSat: 0, balanceSat: 720000000 }, false);
ok('new funds emit a funding event', kinds(evs).includes('funding'));

// ── drained to zero → critical ────────────────────────────────────────────────
evs = pw._classify(prevHidden, row71, { exposed: true, fundedSat: 710198116, spentSat: 710198116, balanceSat: 0 }, false);
ok('drain to zero emits drained (critical)', kinds(evs).includes('drained') && evs.find((e) => e.kind === 'drained').severity === 'critical');

// ── first run: silent unless already cheap+exposed ────────────────────────────
ok('first run of a hidden address says nothing', pw._classify(null, row71, { exposed: false, fundedSat: 1, spentSat: 0, balanceSat: 1 }, true).length === 0);
ok('first run of an already-cheap exposed address alerts once', kinds(pw._classify(null, row71, { exposed: true, fundedSat: 1, spentSat: 1, balanceSat: 0 }, true)).includes('baseline-cheap'));
ok('first run of an exposed-but-costly address stays quiet', pw._classify(null, row140, { exposed: true, fundedSat: 1, spentSat: 1, balanceSat: 0 }, true).length === 0);

// ── unreachable previous poll must not fake a transition ──────────────────────
evs = pw._classify({ lastError: 'unreachable' }, row71, { exposed: true, fundedSat: 1, spentSat: 1, balanceSat: 0 }, false);
ok('a failed prior poll never fabricates a transition', evs.length === 0, JSON.stringify(evs));

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
