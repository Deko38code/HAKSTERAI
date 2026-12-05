#!/usr/bin/env node
/* Muse copy probe — deterministic, no model call.
 *
 * Pins the honesty rules in museCopy.js (§10, §13, §50.1):
 *   • a draft that invents a price is rejected
 *   • a draft that drops the link or the live promo code is rejected
 *   • the static fallback always carries the link (and the code when live)
 *   • a `composed` creative is posted verbatim, never re-wrapped
 *   • the brief is built from the live promo, never a hard-coded offer
 *
 * Run: node server/__smoke__/muse-copy-probe.mjs
 */
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const path = require('path');
const SERVER = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

const museCopy = require(path.join(SERVER, 'museCopy.js'));
const adBots = require(path.join(SERVER, 'adBots.js'));

const plans = [
  { id: 'free', name: 'HaksterAI Free', prices: [{ amount: 0, billingCycle: 'monthly' }] },
  { id: 'calls_145', name: 'HaksterAI 96 Call Pack', prices: [{ amount: 145, billingCycle: 'monthly' }] },
];

const b = museCopy.brief({ product: 'haksterai', plans });

console.log('\nmuse-copy probe\n');

ok('brief is built for haksterai', b && b.product === 'haksterai');
ok('brief carries the product url', b && b.url === 'https://haksterai.com');
ok('brief lists only paid plans', b && b.plans.length === 1 && b.plans[0].amount === 145);
ok('brief reports the live promo state truthfully', b && (b.promo === null || typeof b.promo.code === 'string'));

// ── validateCopy ───────────────────────────────────────────────────────────
const good = `Run your own agent harness. ${b.url}`;
ok('a plain draft with the link passes', museCopy.validateCopy(good, b).ok);

const invented = `Only $19/month! ${b.url}`;
const v1 = museCopy.validateCopy(invented, b);
ok('an invented price is rejected', !v1.ok && v1.reasons.join().includes('invented price'), JSON.stringify(v1.reasons));

const realPrice = `Plans from $145/mo. ${b.url}`;
ok('a price that came from the catalogue passes', museCopy.validateCopy(realPrice, b).ok);

const noUrl = 'Run your own agent harness today.';
ok('a draft without the link is rejected', !museCopy.validateCopy(noUrl, b).ok);

if (b.promo && b.promo.code) {
  const withCode = `Come back: code ${b.promo.code}. ${b.url}`;
  ok('a draft with the live code passes', museCopy.validateCopy(withCode, b).ok);
  const wrongCode = `Come back: code SAVE20NOW. ${b.url}`;
  const vc = museCopy.validateCopy(wrongCode, b);
  ok('a draft carrying an invented code is rejected', !vc.ok && vc.reasons.join().includes('unknown code'), JSON.stringify(vc.reasons));
  const silent = `Run your own agent harness. ${b.url}`;
  ok('leaving the offer out entirely is allowed', museCopy.validateCopy(silent, b).ok);
} else {
  const anyCode = `Come back: code SAVE20NOW. ${b.url}`;
  ok('with no live promo the code must be absent', !museCopy.validateCopy(anyCode, b).ok);
  ok('a plain draft passes when no offer is live', museCopy.validateCopy(`Agent harness. ${b.url}`, b).ok);
}

// ── cleanDraft ─────────────────────────────────────────────────────────────
ok('a fenced draft is unwrapped', museCopy.cleanDraft('```\nhello\n```') === 'hello');
ok('a "Post:" label is stripped', museCopy.cleanDraft('Post: hello there') === 'hello there');
ok('wrapping quotes are stripped', museCopy.cleanDraft('"hello there"') === 'hello there');

// ── static fallback ────────────────────────────────────────────────────────
const st = museCopy.staticFor(b);
ok('the static fallback carries the link', st.includes(b.url));
if (b.promo && b.promo.code) ok('the static fallback carries the live code', st.includes(b.promo.code));
else ok('the static fallback carries no invented code', !/code:? [A-Z0-9]{4,}/i.test(st));

// ── composed creative is posted verbatim ───────────────────────────────────
const composed = { text: `Body with link ${b.url} and #tag`, url: b.url, tags: [], composed: true };
const rendered = adBots.renderAd(composed);
ok('a composed creative is not re-wrapped', rendered === composed.text, rendered);
ok('the link appears exactly once in a composed body',
  rendered.split(b.url).length - 1 === 1);
const plain = adBots.renderAd({ text: 'plain', url: b.url, tags: ['AI'] });
ok('a normal creative still gets url + tags appended', plain.includes(b.url) && plain.includes('#AI'));

// ── lane ───────────────────────────────────────────────────────────────────
const lane = museCopy.laneInfo();
ok('laneInfo names a lane without a model call', lane && typeof lane.lane === 'string' && lane.lane.length > 0, JSON.stringify(lane));
ok('Muse prefers our own lane (claude-cli)', lane && lane.prefers === 'claude-cli');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
