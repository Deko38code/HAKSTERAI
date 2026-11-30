#!/usr/bin/env node
'use strict';

/**
 * price-margin-probe — proves every price on the shelf clears our profit floor.
 *
 * Owner, 2026-11-30: "make sure all prices are in our profit range ... make sure we will make
 * profit". The audit module (server/src/priceMargin.js) is the arithmetic; this probe is the
 * evidence (§13, §50.1):
 *
 *   1. fixture assertions pin the arithmetic (card fee, ladder sizing, yearly monthly-equivalent,
 *      intro month, per-seat, per-day, tracker account plan);
 *   2. the REAL catalog is lifted out of server/src/index.js and audited;
 *   3. no paid price may be a LOSS on any basis, and the number of THIN prices is reported so a
 *      change that pushes one below the floor fails here instead of in a customer's invoice.
 *
 * Usage: node server/__smoke__/price-margin-probe.mjs [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(HERE, '..', 'src', 'index.js');
const pm = require('../src/priceMargin.js');

let pass = 0;
let fail = 0;
const fails = [];
function ok(cond, label, detail) {
  if (cond) { pass++; return true; }
  fail++; fails.push(label + (detail ? ` — ${detail}` : ''));
  return false;
}
const near = (a, b, eps = 0.02) => Math.abs(a - b) <= eps;

// ── 1. fixture arithmetic ───────────────────────────────────────────────────
const fixtureLimits = { lite: 280, starter_plus: 570 };
const fixtureCatalog = [
  { id: 'free', name: 'Free', prices: [{ id: 'free', amount: 0, billingCycle: 'monthly' }] },
  { id: 'calls_145', name: '96 Call Pack', prices: [{ id: 'calls_145_monthly', amount: 145, billingCycle: 'monthly', tokens: 96 }] },
  { id: 'lite', name: 'Lite', prices: [{ id: 'lite_monthly', amount: 345, billingCycle: 'monthly' }] },
  { id: 'starter_plus', name: 'Starter Plus', prices: [
    { id: 'starter_plus_monthly', amount: 1144, billingCycle: 'monthly', introAmount: 644 },
    { id: 'starter_plus_yearly', amount: 11044, billingCycle: 'yearly' },
  ] },
  { id: 'try_me', name: 'Try Me', prices: [{ id: 'try_me_monthly', amount: 1645, billingCycle: 'monthly', callsPerDay: 50 }] },
  { id: 'team_25', name: 'Team 25', prices: [{ id: 'team_25_monthly', amount: 27125, billingCycle: 'monthly', fixedSeats: 25, seatsIncluded: 1000 }] },
  { id: 'tracker_pro', name: 'Tracker Pro', accountPlan: 'starter_plus', group: 'tracker', prices: [{ id: 'tracker_pro_monthly', amount: 2900, billingCycle: 'monthly' }] },
];

const measured = { calls: 172, avgInTok: 16609, avgOutTok: 292, recordedCostUsd: 0 };
const fx = pm.auditCatalog(fixtureCatalog, fixtureLimits, measured);
const byId = Object.fromEntries(fx.rows.map((r) => [r.price, r]));

ok(byId.calls_145_monthly.monthlyCalls === 96, 'fixture: ladder rung grants 96 calls');
ok(byId.calls_145_monthly.netCents === 100, 'fixture: $1.45 less the $0.45 card fee = $1.00 net', String(byId.calls_145_monthly.netCents));
ok(byId.lite_monthly.monthlyCalls === 280, 'fixture: lite allowance from the plan id');
ok(byId.starter_plus_monthly.monthlyCalls === 570, 'fixture: starter_plus allowance');
ok(byId.starter_plus_yearly.monthlyNetCents === 916.58, 'fixture: yearly is compared monthly', String(byId.starter_plus_yearly.monthlyNetCents));
ok(byId.try_me_monthly.monthlyCalls === 1520, 'fixture: 50/day annualised to 1520/month', String(byId.try_me_monthly.monthlyCalls));
ok(byId.team_25_monthly.monthlyCalls === 25000, 'fixture: 25 seats x 1000 calls');
ok(byId.tracker_pro_monthly.monthlyCalls === 570, 'fixture: tracker plan inherits its accountPlan cap');
ok(byId.starter_plus_monthly.worstMonth.shelfCents === 644, 'fixture: intro month is the worst month');
ok(byId.starter_plus_monthly.verdict === 'PROFIT', 'fixture: starter_plus clears the floor');
ok(byId.starter_plus_monthly.worstMonth.verdict === 'PROFIT', 'fixture: starter_plus intro clears the floor');
ok(byId.tracker_pro_monthly.cashVerdict === 'PROFIT', 'fixture: cash basis is always profitable');
ok(fx.freeTier.length === 1 && fx.freeTier[0].plan === 'free', 'fixture: free tier reported separately');
ok(fx.rows.find((r) => r.price === 'lite_monthly').bases.cash.infinite === true, 'fixture: zero cash cost is marked infinite, not unknown');
ok(fx.rows.find((r) => r.price === 'starter_plus_monthly').worstMonth.measuredVerdict != null, 'fixture: intro month is stress-tested on the measured basis too');
ok(near(pm.listCostPerCall(6643, 523), 0.00208, 0.00001), 'fixture: catalog basis is $0.00208/call', String(pm.listCostPerCall(6643, 523)));
ok(pm.verdictFor(5) === 'PROFIT' && pm.verdictFor(4.99) === 'THIN' && pm.verdictFor(0.99) === 'LOSS', 'fixture: verdict bands');
// The worst-case month is the calendar's longest, not the average month.
ok(byId.try_me_monthly.worstMonth.calls === 1550, 'fixture: worst-case month gives 50/day x 31 days, not the 30.4 average', String(byId.try_me_monthly.worstMonth.calls));
ok(byId.try_me_monthly.worstMonth.verdict === 'THIN' && byId.try_me_monthly.verdict === 'PROFIT',
  'fixture: Try Me Now is PROFIT at the average month and below the floor at the 31-day month');
// A plan with no allowance is reported as uncapped, never as a thin margin.
const uncappedFx = pm.auditCatalog([{ id: 'novel', name: 'Novel', prices: [{ id: 'novel_monthly', amount: 500, billingCycle: 'monthly' }] }], {}, measured);
ok(uncappedFx.belowFloor.length === 0 && uncappedFx.summary.uncapped.length === 1,
  'fixture: an uncapped price is reported as uncapped, not as below floor',
  `belowFloor ${uncappedFx.belowFloor.length}, uncapped ${uncappedFx.summary.uncapped.length}`);
// The measured basis is the strictest reading; a 1:1–5:1 price there must be surfaced.
ok(byId.lite_monthly.measuredVerdict === 'THIN' && fx.thinAtMeasured.some((r) => r.price === 'lite_monthly'),
  'fixture: a price between 1:1 and 5:1 at the measured basis is listed, not only a loss');
// A one-month intro on a yearly price cannot become a monthly price by dividing by twelve.
const yearlyIntroFx = pm.auditCatalog([{ id: 'yr', name: 'Yearly', prices: [{ id: 'yr_yearly', amount: 120000, billingCycle: 'yearly', introAmount: 6000, tokens: 100 }] }], {}, measured);
ok(yearlyIntroFx.rows[0].worstMonth.introCents === null && /not divided by 12/.test(yearlyIntroFx.rows[0].worstMonth.why || ''),
  'fixture: a yearly price carrying an introAmount is refused, not silently divided by 12',
  String(yearlyIntroFx.rows[0].worstMonth.why));

// ── 2. the real catalog ─────────────────────────────────────────────────────
function liftCatalog() {
  const src = fs.readFileSync(INDEX, 'utf8');
  const start = src.indexOf('const PRICING_CATALOG = [');
  const splice = src.indexOf('PRICING_CATALOG.splice(1, 0, ...CALL_LADDER);');
  if (start < 0 || splice < 0) throw new Error('could not locate PRICING_CATALOG / CALL_LADDER in index.js');
  const chunk = src.slice(start, splice) + '\nPRICING_CATALOG.splice(1, 0, ...CALL_LADDER);';
  const prelude = 'const ENTERPRISE_MONTHLY_CENTS = parseInt(process.env.PRICE_ENTERPRISE_MONTHLY_CENTS || "10044", 10);'
    + 'const ENTERPRISE_HALF_CENTS = Math.round(ENTERPRISE_MONTHLY_CENTS / 2);\n';
  const build = new Function('process', prelude + chunk + '\nreturn { PRICING_CATALOG, CALL_LADDER };');
  const stub = { env: new Proxy({}, { get: () => undefined }) };

  const limitsStart = src.indexOf('const CAPPED_PLAN_CALL_LIMITS = {');
  const limitsEnd = src.indexOf('};', limitsStart);
  if (limitsStart < 0 || limitsEnd < 0) throw new Error('could not locate CAPPED_PLAN_CALL_LIMITS');
  const limitsChunk = 'const FREE_USAGE_LIMIT=5;const LITE_USAGE_LIMIT=280;\n' + src.slice(limitsStart, limitsEnd + 2);
  const getLimits = new Function(limitsChunk + '\nreturn CAPPED_PLAN_CALL_LIMITS;');

  const built = build(stub);
  const callLimits = getLimits();
  for (const rung of built.CALL_LADDER) callLimits[rung.id] = rung.prices[0].tokens;
  return { catalog: built.PRICING_CATALOG, callLimits };
}

let real = null;
try {
  const { catalog, callLimits } = liftCatalog();
  real = pm.auditCatalog(catalog, callLimits, measured);
  ok(real.rows.length > 40, 'real: catalog lifted', `${real.rows.length} prices`);
  ok(real.summary.anyLoss === false, 'real: no paid price is a LOSS on any basis',
    real.belowMeasured.map((r) => r.price).join(', ') || '');
  ok(real.belowFloor.length === 0, 'real: every paid price clears 5:1 at the catalog basis',
    real.belowFloor.map((r) => `${r.price} ${r.bases.catalog.ratio}:1`).join(', '));
  ok(real.summary.uncapped.length === 0, 'real: every priced plan has a call allowance (no Infinity cap)',
    real.summary.uncapped.join(', '));
  // Pinned worst months: the only prices that fall below the 5:1 floor on their CHEAPEST buyable
  // month today. A new entry means a cap or a discount changed — it must be a deliberate edit of
  // this list with a reason, never a silent pass (§10, §13, §50.1).
  const KNOWN_WORST_MONTHS = ['enterprise_monthly', 'try_me_monthly'];
  const worstNames = real.worstMonthBelowFloor.map((r) => r.price).sort();
  ok(JSON.stringify(worstNames) === JSON.stringify(KNOWN_WORST_MONTHS),
    'real: the sub-floor worst months are exactly the two known ones',
    worstNames.join(', ') || 'none');
  ok(real.worstMonthBelowFloor.every((r) => r.worstMonth.verdict !== 'LOSS'),
    'real: no worst-case month loses money');
  ok(real.rows.filter((r) => r.shelfCents > 0).every((r) => r.cashVerdict === 'PROFIT'), 'real: every price is profitable on the cash basis');
} catch (err) {
  ok(false, 'real: catalog lifted and audited', err.message);
}

// ── 3. report ───────────────────────────────────────────────────────────────
const json = process.argv.includes('--json');
const report = { fixture: { pass, fail, fails }, real };

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  if (real) {
    console.log(`prices: ${real.summary.prices} (paid ${real.summary.paidPrices}, free ${real.summary.freePrices})`);
    console.log(`bases: catalog $${real.bases.catalog.perCallUsd}/call · measured $${real.bases.measured.perCallUsd}/call (${real.measured.avgInTok} in / ${real.measured.avgOutTok} out, ${real.measured.calls} calls, $${real.measured.recordedCostUsd} cash) · cash $0`);
    console.log(`clears 5:1 at catalog basis: ${real.summary.profitAtCatalogBasis}/${real.summary.paidPrices}`);
    console.log(`between 1:1 and 5:1 at this box's measured call size: ${real.summary.thinAtMeasuredBasis}/${real.summary.paidPrices}`);
    if (real.worstMonthBelowFloor.length) {
      console.log('worst-case buyable months below the floor:');
      for (const r of real.worstMonthBelowFloor) console.log(`  ${r.price.padEnd(26)} ${r.worstMonth.ratio}:1 (${r.worstMonth.why})`);
    }
    if (real.belowFloor.length) {
      console.log('below 5:1 at catalog basis:');
      for (const r of real.belowFloor) console.log(`  ${r.price.padEnd(26)} ${r.bases.catalog.ratio}:1`);
    }
    if (real.belowMeasured.length) {
      console.log('LOSS at measured basis:');
      for (const r of real.belowMeasured) console.log(`  ${r.price.padEnd(26)} ${r.bases.measured.ratio}:1`);
    }
  }
  console.log(`\n${pass} pass, ${fail} fail`);
  for (const f of fails) console.log('  ✗ ' + f);
}

process.exit(fail === 0 ? 0 : 1);
