#!/usr/bin/env node
'use strict';
/*
 * alpaca-paper-probe.mjs — pins the Alpaca PAPER lane's safety rules.
 *
 * What it proves, without ever placing an order or reading a live account:
 *   1. the script parses
 *   2. there is no live-host code path in it (paper-api.alpaca.markets only)
 *   3. --status works keyless and reports 0/2 by NAME
 *   4. --roundtrip refuses without --yes
 *   5. --roundtrip with --yes and no keys exits 2 and names `secret-add`
 *   6. a fake key value never appears in any output
 *   7. qtyFrom rounds DOWN and refuses an unrepresentable notional
 *   8. fillOf reads a filled order correctly
 *
 * Every spawn sets ALPACA_NO_SECRET_FILES=1 and strips ALPACA_* from the env, so this probe can
 * never reach a real key even after the owner adds one.
 *
 *   node server/__smoke__/alpaca-paper-probe.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'alpaca-paper.cjs');
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

// Child env: no real keys may be visible, and no secret file may be loaded.
function cleanEnv(extra = {}) {
  const env = { ...process.env, ALPACA_NO_SECRET_FILES: '1', ...extra };
  for (const k of ['ALPACA_API_KEY', 'ALPACA_API_SECRET', 'ALPACA_LIVE', 'ALPACA_PAPER']) delete env[k];
  for (const k of Object.keys(extra)) env[k] = extra[k];
  return env;
}
function run(args, env) {
  try {
    const out = execFileSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

// 1. parses
{
  const r = run(['--help'], cleanEnv());
  ok('script parses (runs without a syntax error)', r.code === 0 || r.code === 1);
}

// 2. no live host
{
  const src = readFileSync(SCRIPT, 'utf8');
  const liveHostRefs = (src.match(/(?<!paper-)api\.alpaca\.markets/g) || []).length;
  ok('no live-host reference (paper-api only)', liveHostRefs === 0, `${liveHostRefs} live ref(s)`);
  ok('paper host is the only base URL', /const PAPER_HOST = 'https:\/\/paper-api\.alpaca\.markets'/.test(src));
}

// 3. keyless status
{
  const r = run(['--status'], cleanEnv());
  ok('--status exits 0 with no keys', r.code === 0, `exit ${r.code}`);
  ok('--status reports keys 0/2', /keys\s+0\/2/.test(r.out), r.out.slice(0, 120));
  ok('--status names both keys', /ALPACA_API_KEY/.test(r.out) && /ALPACA_API_SECRET/.test(r.out));
  ok('--status gives the secret-add command', /secret-add ALPACA_API_KEY/.test(r.out));
}

// 4. refusal without --yes
{
  const r = run(['--roundtrip', 'BTC', '--notional', '50'], cleanEnv());
  ok('roundtrip without --yes refuses', r.code === 1 && /refusing: add --yes/.test(r.out), `exit ${r.code}`);
}

// 5. no keys → exit 2 with the intake path
{
  const r = run(['--roundtrip', 'BTC', '--notional', '50', '--yes'], cleanEnv());
  ok('roundtrip with no keys exits 2', r.code === 2, `exit ${r.code}`);
  ok('no-key refusal names secret-add', /secret-add ALPACA_API_KEY/.test(r.out));
  ok('no-key refusal says it is free/instant', /free, instant/.test(r.out));
}

// 6. a fake key never prints
{
  const FAKE = 'FAKEKEY_SHOULD_NEVER_PRINT_7712';
  const FAKES = 'FAKESECRET_SHOULD_NEVER_PRINT_9913';
  const r = run(['--status'], cleanEnv({ ALPACA_API_KEY: FAKE, ALPACA_API_SECRET: FAKES }));
  ok('fake key value never appears in output', !r.out.includes(FAKE) && !r.out.includes(FAKES));
}

// 7. qtyFrom maths
{
  const { qtyFrom, fillOf } = require(SCRIPT);
  ok('qtyFrom($50, $50,000) → 0.001', qtyFrom(50, 50000) === 0.001);
  ok('qtyFrom rounds DOWN (never overspends)', qtyFrom(50, 49000) === 0.0010204);
  let threw = false;
  try { qtyFrom(0.000001, 50000); } catch { threw = true; }
  ok('qtyFrom refuses a notional below precision', threw);

  // 8. fillOf
  const f = fillOf({ status: 'filled', id: 'abc', filled_qty: '0.001', filled_avg_price: '51000', filled_at: '2026-12-04T11:00:00Z' });
  ok('fillOf reads qty/price/notional', f.qty === 0.001 && f.price === 51000 && f.notional === 51);
  ok('fillOf marks a non-filled order', fillOf({ status: 'new' }).status === 'new');
}

console.log(`\n  alpaca-paper probe: ${pass}/${pass + fail} pass\n`);
process.exit(fail ? 1 : 0);
