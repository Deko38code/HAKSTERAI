#!/usr/bin/env node
/* Live route check for Muse — mounts metaAgent on a throwaway express app and
 * exercises the two new routes plus a generate-then-plan campaign. Kept out of
 * the probe suite because it spends one real model call.
 *
 * Run: node server/__smoke__/muse-routes-live.mjs
 */
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const path = require('path');
const SERVER = path.join(path.dirname(new URL(import.meta.url).pathname), '..');

const express = require('express');
const metaAgent = require(path.join(SERVER, 'src', 'metaAgent.js'));

const PLANS = [
  { id: 'free', name: 'HaksterAI Free', prices: [{ amount: 0, billingCycle: 'monthly' }] },
  { id: 'calls_145', name: 'HaksterAI 96 Call Pack', prices: [{ amount: 145, billingCycle: 'monthly' }] },
];

const app = express();
app.use(express.json());
metaAgent.mountMetaAgent(app, { requireOwner: (_q, _s, n) => n(), catalog: () => PLANS });

const srv = app.listen(0);
await new Promise((r) => srv.once('listening', r));
const port = srv.address().port;
const base = `http://127.0.0.1:${port}/api/meta-agent`;
const get = async (p) => (await fetch(base + p)).json();
const post = async (p, body) => (await fetch(base + p, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})).json();

let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log('  ✓ ' + name);
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

console.log('\nmuse routes (live)\n');

const br = await get('/muse/brief?product=haksterai');
ok('GET /muse/brief answers', br.ok === true);
ok('brief names our lane', br.copy && br.copy.lane === 'claude-cli', JSON.stringify(br.copy));
ok('brief carries the live promo', br.brief && br.brief.promo && typeof br.brief.promo.code === 'string', JSON.stringify(br.brief && br.brief.promo));
ok('brief carries the catalogue price', br.brief && br.brief.plans.length === 1 && br.brief.plans[0].amount === 145);

const t0 = Date.now();
const camp = await post('/campaign', { product: 'haksterai', generate: true, platforms: ['meta-page'], approved: false });
const ms = Date.now() - t0;
ok('POST /campaign with generate answers', camp.ok === false && camp.approved === false, JSON.stringify(camp).slice(0, 200));
ok('it reports the copy provenance', camp.copy && ['model', 'static'].includes(camp.copy.source), JSON.stringify(camp.copy));
ok('the draft carries the link', camp.creative && camp.creative.rendered.includes('https://haksterai.com'));
ok('the draft is not double-wrapped (link appears once)',
  camp.creative && camp.creative.rendered.split('https://haksterai.com').length - 1 === 1, camp.creative && camp.creative.rendered);
ok('meta-page is named as the target with its missing credential', Array.isArray(camp.wouldPost) && camp.wouldPost.some((w) => w.platform === 'meta-page'));
ok('nothing was posted (approved:false)', !camp.posted || camp.posted.length === 0);
console.log(`  · copy took ${ms} ms via ${camp.copy && camp.copy.lane} / ${camp.copy && camp.copy.model}`);

console.log('\n--- the draft ---');
console.log(camp.creative.rendered);
console.log(`\n${fail ? 'FAILED' : 'ALL PASS'} (${fail} failed)`);
srv.close();
process.exit(fail ? 1 : 0);
