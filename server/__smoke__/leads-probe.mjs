#!/usr/bin/env node
/**
 * Leads probe — slices the REAL build-notes handler block out of
 * server/src/index.js and runs it against a throwaway leads DB.
 *
 * Checks:
 *   1. a plain form post stores the lead and redirects to /build-notes?ok=1
 *   2. a bad email redirects with err=email and stores nothing
 *   3. a JSON post answers {ok:true} and a repeat answers duplicate
 *   4. GET /api/admin/leads without an owner key is refused
 *   5. GET /api/admin/leads with the owner key returns rows + stats
 *   6. GET /api/admin/leads.csv is an attachment and is owner-gated
 *   7. a burst from one address is throttled with 429
 *
 * Run: node server/__smoke__/leads-probe.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const indexSrc = fs.readFileSync(path.join(root, 'server', 'src', 'index.js'), 'utf8');

const START = '// ── Build-notes lead capture + owner lead desk';
const END = '// ── Owner-only admin pages';
const from = indexSrc.indexOf(START);
const to = indexSrc.indexOf(END, from);
if (from < 0 || to < 0) {
  console.error('✗ could not locate the leads block in server/src/index.js');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leads-probe-'));
process.env.LEADS_DB = path.join(tmp, 'leads.db');

const express = require(path.join(root, 'node_modules', 'express'));
const leadsPath = path.join(root, 'server', 'src', 'leads.js');

const region = indexSrc
  .slice(from, to)
  .replace("require('./leads')", `require(${JSON.stringify(leadsPath)})`);

const app = express();
const requireOwner = (req, res, next) => {
  if (req.get('x-api-key') !== 'owner-test-key') return res.status(401).json({ error: 'Sign in required' });
  next();
};
// eslint-disable-next-line no-new-func
new Function('app', 'express', 'require', 'requireOwner', region)(app, express, require, requireOwner);

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

try {
  // 1. plain form post
  let r = await fetch(`${base}/api/leads/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'probe/1.0' },
    body: new URLSearchParams({ email: 'First@Example.com', source: 'utm_source_x', medium: 'social', campaign: 'launch' }).toString(),
    redirect: 'manual',
  });
  check('form post redirects to thanks', r.status === 303 && r.headers.get('location') === '/build-notes?ok=1', `status ${r.status} → ${r.headers.get('location')}`);

  // 2. bad email
  r = await fetch(`${base}/api/leads/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'email=not-an-email',
    redirect: 'manual',
  });
  check('bad email redirects to err=email', r.status === 303 && r.headers.get('location') === '/build-notes?err=email');

  // 3. json + duplicate
  r = await fetch(`${base}/api/leads/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ email: 'first@example.com' }),
  });
  let body = await r.json();
  check('repeat signup is a success and a duplicate', r.status === 200 && body.ok === true && body.duplicate === true, JSON.stringify(body));

  // second real lead for list/csv
  await fetch(`${base}/api/leads/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ email: 'second@site.io', campaign: 'a,b"c' }),
  });

  // 4. admin read without a key
  r = await fetch(`${base}/api/admin/leads`);
  check('admin read is refused without a key', r.status === 401);

  // 5. admin read with a key
  r = await fetch(`${base}/api/admin/leads`, { headers: { 'x-api-key': 'owner-test-key' } });
  body = await r.json();
  check(
    'owner read returns rows and stats',
    r.status === 200 && body.total === 2 && body.rows.length === 2 && body.stats.total === 2 && body.rows[0].email === 'second@site.io',
    JSON.stringify({ total: body.total, stats: body.stats })
  );
  const first = body.rows.find((x) => x.email === 'first@example.com');
  check('form lead kept its campaign fields', first && first.source === 'utm_source_x' && first.medium === 'social' && first.campaign === 'launch');

  // 6. csv
  r = await fetch(`${base}/api/admin/leads.csv`);
  check('csv is refused without a key', r.status === 401);
  r = await fetch(`${base}/api/admin/leads.csv`, { headers: { 'x-api-key': 'owner-test-key' } });
  const csv = await r.text();
  check(
    'csv is an attachment with a header row',
    r.status === 200
      && /text\/csv/.test(r.headers.get('content-type') || '')
      && /attachment; filename="leads-/.test(r.headers.get('content-disposition') || '')
      && csv.startsWith('id,email,source,medium,campaign,referrer,created_at')
      && csv.includes('"a,b""c"'),
    csv.split('\r\n')[0]
  );

  // 7. throttle
  let throttled = false;
  for (let i = 0; i < 8; i++) {
    r = await fetch(`${base}/api/leads/subscribe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ email: `burst${i}@site.io` }),
    });
    if (r.status === 429) { throttled = true; break; }
  }
  check('a burst from one address is throttled', throttled);

  console.log(`\nleads-probe: ${pass}/${pass + fail} checks pass`);
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

process.exit(fail ? 1 : 0);
