// threadsTarget probe — the $/day back-solve, exercised against a throwaway data dir.
// Offline: no network, no credential. Proves the two honesty rules that matter:
//   • no price  -> refuses, and names the exact field it needs
//   • no measured rate -> never asserts one; states the grid of "what has to be true"
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-target-'));
process.env.HAKSTER_THREADS_DATA_DIR = tmp;

const require = createRequire(import.meta.url);
const eng = require('../src/threadsEngine.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

console.log('threadsTarget probe');

/* 1. Refusals — no brief, no goal, no price. */
const noBrief = eng.target({ goalPerDay: 1000, price: 1500 });
ok('target without a brief refused', noBrief.ok === false && /brief/.test(noBrief.error));

const brief = {
  product: 'custom AI + web builds for small businesses',
  audience: 'owner-operated service businesses doing $20k+/mo',
  topic: 'small-business automation',
  niche: 'small-business automation',
  outcome: 'a site and an agent that answer the phone and book the job',
  price: '$1,500 per build',
  painPoints: ['a phone nobody answers after 5pm', 'a site that has not changed since 2019'],
  numbers: [{ value: '100/100', label: 'on-site SEO audit' }],
  proofs: [{ claim: 'shipped a junk-removal site scoring 100/100', change: 'rebuilt the page structure and every image alt' }],
  dmKeyword: 'BUILD',
};
assert.equal(eng.saveBrief(brief).ok, true);

const noGoal = eng.target({});
ok('target without a goal refused', noGoal.ok === false && /goalPerDay/.test(noGoal.error));

// A brief whose price cannot be read must not be silently guessed.
eng.saveBrief({ ...brief, price: '' });
const noPrice = eng.target({ goalPerDay: 1000 });
ok('target without a readable price refused', noPrice.ok === false && /price/.test(noPrice.error));
ok('the refusal names the exact field to send', typeof noPrice.ask === 'string' && /price/i.test(noPrice.ask));
eng.saveBrief(brief);

/* 2. The exact arithmetic — price read out of real money strings. */
const base = eng.target({ goalPerDay: 1000 });
ok('goal and price parse out of the brief', base.ok === true && base.price === 1500);
ok('sales/day is exact at the stated price', Math.abs(base.salesPerDay - 0.67) < 0.005, String(base.salesPerDay));
ok('sub-daily sales are stated as one sale every N days', base.daysPerSale === 1.5, String(base.daysPerSale));
ok('nothing measured yet -> needs-measurement', base.verdict === 'needs-measurement', base.verdict);
ok('the verdict explains itself', typeof base.why === 'string' && base.why.length > 40);
ok('no measured rate is asserted', base.supported === null && base.funnel.closeRate === null);

/* 3. The grid is an honest statement of what has to be true, not a claim. */
ok('grid carries both axes', base.grid.dmRateAxis.length === 6 && base.grid.closeRateAxis.length === 5);
ok('grid cell math is the back-solve', base.grid.rows[0].cells[0].viewsPerDay === Math.ceil(1000 / 1500 / 0.1 / 1 * 1000));
ok('grid carries its own caveat', /rate is a claim/i.test(base.caveat));

/* 4. A price that cannot carry the goal is named as the problem. */
eng.saveBrief({ ...brief, price: '$1.85/mo' });
const cheap = eng.target({ goalPerDay: 1000 });
ok('a $1.85 price is called price-too-low', cheap.verdict === 'price-too-low', cheap.verdict);
ok('the sales volume is stated plainly', cheap.salesPerDay === 540.54, String(cheap.salesPerDay));
eng.saveBrief(brief);

/* 5. Missing is not zero: a post with no recorded dms must not dilute the rate. */
const plan = eng.plan({ days: 4, startDate: '2027-02-01' });
assert.equal(plan.ok, true);
const ids = eng._internal.readState().posts.map((p) => p.id);
eng.recordMetrics(ids[0], { views: 10000, dms: 20, sales: 2 });
eng.recordMetrics(ids[1], { views: 10000 });
const f1 = eng.funnel();
ok('a missing dms field does not count as zero', f1.dmPer1kViews === 2, String(f1.dmPer1kViews));
ok('the funnel counts which posts carried the rate', f1.postsWithDms === 1 && f1.measuredPosts === 2);

/* 6. Enough measured posts and the cell fills itself in from real data. */
for (let i = 2; i < 12; i++) eng.recordMetrics(ids[i], { views: 10000, dms: 20, sales: 2 });
const measured = eng.target({ goalPerDay: 1000 });
ok('12 measured posts reach usable confidence', measured.funnel.confidence === 'usable', measured.funnel.confidence);
ok('the supported cell comes from the owner data', measured.supported.dmPer1kViews === 2 && measured.supported.closeRate === 0.1);
ok('the verdict is now computed, not deferred', ['reachable', 'reach-gap'].includes(measured.verdict), measured.verdict);
ok('the supported cell states its own reach', measured.supported.viewsPerDay === 3334, String(measured.supported.viewsPerDay));
ok('reach-per-day is the measured median times posts/day', measured.reachPerDay === 30000, String(measured.reachPerDay));

/* 7. The goal is recorded, so the loop has a history. */
const log = fs.readFileSync(path.join(tmp, 'threads-engine-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
ok('every goal run is on the ledger', log.filter((r) => r.event === 'target').length >= 3);
ok('the ledger stores no token', log.every((r) => !JSON.stringify(r).match(/access_token|EAA[A-Za-z0-9]{10}/)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
