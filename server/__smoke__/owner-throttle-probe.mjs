#!/usr/bin/env node
/**
 * Owner-auth throttle probe — 2026-12-13.
 *
 * The brute-force throttle behind /api/dashboard and every owner route used to
 * count a request that carried NO credential as a failed owner attempt. The
 * public site's own pages ask for /api/dashboard on load while signed out, so a
 * few ordinary page loads (four such calls on /terminal, five on /hakterm) spent
 * the 12-attempt budget and blocked the owner's whole network for 10 minutes
 * (live server log: five [owner-auth] blocks from one IPv6 /64).
 *
 * This probe slices the real functions out of server/src/index.js and exercises
 * them, so the rule cannot drift: no credential = not an attempt; a valid
 * signed-in non-owner = permission denial, audited but never throttled; a
 * presented-but-unrecognised key = a guess, counted and blocked at 12.
 *
 * The functions are self-contained module globals, so the slice is stubbed with
 * a fake request IP resolver and a fake audit sink. Nothing here starts the
 * server, touches the DB, or changes any file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.resolve(here, '..', 'src', 'index.js');
const src = fs.readFileSync(SOURCE, 'utf8');

function grab(name) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('not found in ' + SOURCE + ': ' + name);
  let i = src.indexOf('{', at);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (!depth) return src.slice(at, i + 1); }
  }
  throw new Error('unbalanced function: ' + name);
}

const consts = src.slice(src.indexOf('const OWNER_AUTH_THRESHOLD'), src.indexOf('const ownerAuthBuckets'));
const code = [
  consts,
  'const ownerAuthBuckets = new Map();',
  'let auditRows = [];',
  grab('ownerAuthIp'),
  grab('ownerAuthExempt'),
  grab('ownerAuthThrottled'),
  grab('ownerAuthFailed'),
  grab('providerKeyFromReq'),
].join('\n');

const api = new Function(`
  const ipSignupGuard = { clientIp: (r) => r._ip };
  const getDb = () => ({ prepare: () => ({ run: (...a) => auditRows.push(a) }) });
  ${code}
  return { ownerAuthThrottled, ownerAuthFailed, ownerAuthBuckets, get audits() { return auditRows; } };
`)();

const req = (ip, headers = {}, body = {}) => ({ _ip: ip, headers, body, ip, originalUrl: '/api/dashboard', method: 'GET' });
let pass = 0;
let fail = 0;
const check = (name, cond) => { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } };

// 1. A signed-out page load presents no credential: never counted, never audited.
for (let i = 0; i < 40; i++) api.ownerAuthFailed(req('203.0.113.7'), null);
check('40 no-key denials leave no block', api.ownerAuthThrottled(req('203.0.113.7')) === false);
check('40 no-key denials leave no bucket', api.ownerAuthBuckets.has('203.0.113.7') === false);
check('no-key denials are not audited', api.audits.length === 0);

// 2. A valid signed-in non-owner is a permission denial, not a guess.
for (let i = 0; i < 20; i++) api.ownerAuthFailed(req('203.0.113.8', { 'x-api-key': 'userkey' }), { id: 'u1', email: 'user@example.com' });
check('valid non-owner never throttled', api.ownerAuthThrottled(req('203.0.113.8')) === false);
check('valid non-owner still audited (20 rows)', api.audits.length === 20);

// 3. A presented-but-unrecognised key is still a guess and still blocks at 12.
for (let i = 0; i < 11; i++) api.ownerAuthFailed(req('203.0.113.9', { 'x-api-key': 'guess' + i }), null);
check('11 wrong keys not yet blocked', api.ownerAuthThrottled(req('203.0.113.9')) === false);
api.ownerAuthFailed(req('203.0.113.9', { 'x-api-key': 'guess11' }), null);
check('12 wrong keys blocked', api.ownerAuthThrottled(req('203.0.113.9')) === true);
check('wrong keys are audited', api.audits.length === 32);

// 4. A bearer token is a presented credential too.
api.ownerAuthFailed(req('203.0.113.10', { authorization: 'Bearer abc' }), null);
check('bearer guess counted', api.ownerAuthBuckets.get('203.0.113.10').count === 1);

// 5. LAN / loopback callers stay exempt.
api.ownerAuthFailed(req('10.0.0.210', { 'x-api-key': 'x' }), null);
check('LAN caller exempt', api.ownerAuthThrottled(req('10.0.0.210')) === false && !api.ownerAuthBuckets.has('10.0.0.210'));

console.log(`\n${pass}/${pass + fail} checks pass`);
process.exit(fail ? 1 : 0);
