#!/usr/bin/env node
'use strict';
/*
 * trade-live-probe.mjs — pins the trading bot's decision and execution gates.
 *
 * No network, no keys, no orders. It exercises the pure functions that would move money and
 * asserts they refuse in every case where a real trade must not happen.
 *
 *   node server/__smoke__/trade-live-probe.mjs
 */

import { createRequire } from 'module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { decideExit, DEFAULT_LIVE_POLICY } = require('../../scripts/trade-live.cjs');

const pol = { ...DEFAULT_LIVE_POLICY };
let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};

const pos = (entryAt, sizeUsd = 50, kind = 'major') => ({
  kind,
  entryPrice: 100,
  entryAt,
  sizeUsd,
  qty: sizeUsd / 100,
});
const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString();

// --- exit decisions -------------------------------------------------------------------------

// take profit: gross 14% - 1.2% cost = 12.8% >= 12%
let d = decideExit(pos(hoursAgo(1)), { price: 114, grossPct: 14 }, pol, 0);
ok(d.action === 'SELL' && /take profit/.test(d.why), 'take profit fires at +12.8% net');

// stop loss: gross -9% - 1.2% = -10.2% <= -8%
d = decideExit(pos(hoursAgo(1)), { price: 91, grossPct: -9 }, pol, 0);
ok(d.action === 'SELL' && /stop loss/.test(d.why), 'stop loss fires at -10.2% net');

// max hold
d = decideExit(pos(hoursAgo(49)), { price: 100, grossPct: 0 }, pol, 0);
ok(d.action === 'SELL' && /max hold/.test(d.why), 'max hold fires past 48h');

// the money-on-the-table rule: gross +6% -> net +4.8% ($2.40), peaked +6.5% net,
// gave back 1.7% >= the 1.5% give-back -> SELL. ($2 floor on a $50 trade means 4% net.)
d = decideExit(pos(hoursAgo(2)), { price: 106, grossPct: 6 }, pol, 6.5);
ok(d.action === 'SELL' && /capture/.test(d.why), 'capture rule sells after giving back profit');
ok(d.netUsd >= pol.minProfitUsd, 'capture only fires when the net is worth taking');

// below the arm threshold: peak 2% < arm 3% -> hold even though it gave back
d = decideExit(pos(hoursAgo(2)), { price: 101.2, grossPct: 1.2 }, pol, 2);
ok(d.action === 'HOLD', 'no trailing before the arm threshold');

// tiny profit below minProfitUsd: peak 4%, net 2.9% -> $1.45 < $2 min -> hold
d = decideExit(pos(hoursAgo(2), 50), { price: 104.1, grossPct: 4.1 }, pol, 4);
ok(d.action === 'HOLD', 'ignores sub-$2 net profit');

// no live price means no decision to sell on a guess
d = decideExit(pos(hoursAgo(1)), { error: 'no venue listing' }, pol, 0);
ok(d.action === 'HOLD' && /no live price/.test(d.why), 'a missing quote never triggers a sell');

// meme round-trip cost is charged, so a 1% gross move is a loss
d = decideExit(pos(hoursAgo(1), 50, 'meme'), { price: 101, grossPct: 1 }, pol, 0);
ok(d.netPct < 0, 'meme net is negative after the 1.43% round trip');

// --- live gates -----------------------------------------------------------------------------
// The execution path must refuse. Probing the real gate (not a copy of it) so the assertions
// fail if the guard is ever weakened.

const { liveGate } = require('../../scripts/trade-live.cjs');

const saved = { mode: process.env.TRADING_MODE, key: process.env.KRAKEN_API_KEY, secret: process.env.KRAKEN_API_SECRET };
const restore = () => {
  for (const [k, v] of [['TRADING_MODE', saved.mode], ['KRAKEN_API_KEY', saved.key], ['KRAKEN_API_SECRET', saved.secret]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

delete process.env.TRADING_MODE;
delete process.env.KRAKEN_API_KEY;
delete process.env.KRAKEN_API_SECRET;
ok(/TRADING_MODE/.test(liveGate('bitcoin', 50, pol, 0)), 'refuses when TRADING_MODE is not live');

process.env.TRADING_MODE = 'live';
ok(/key/i.test(liveGate('bitcoin', 50, pol, 0)), 'refuses live mode without a Kraken key');

process.env.KRAKEN_API_KEY = 'probe-key-not-real';
process.env.KRAKEN_API_SECRET = 'probe-secret-not-real';
// §46.4: keys and arming are not enough — the adapter must have one real call on record, so a
// keyed live gate still refuses rather than signing on an unproven path. This box records no
// live proof, which is exactly the state the gate must refuse in.
ok(/unproven/.test(liveGate('bitcoin', 50, pol, 0)), 'refuses a keyed, armed venue with no recorded live proof');

// With a proof ledger naming kraken, every gate passes. The ledger is a throwaway file (proof
// names a real call, so the probe never writes a false entry into the real one) and is read at
// module load in a child process, exactly as production reads it.
const proofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trade-proof-'));
const proofFile = path.join(proofDir, 'proven-adapters.json');
fs.writeFileSync(proofFile, JSON.stringify({ live: ['kraken'], kraken: { mode: 'live', note: 'probe only', at: new Date().toISOString() } }));
const venuesPath = path.resolve(path.dirname(path.dirname(path.dirname(new URL(import.meta.url).pathname))), 'scripts/venues.cjs');
const gateScript = path.join(proofDir, 'gate.cjs');
fs.writeFileSync(gateScript, [
  "'use strict';",
  `const venues = require(${JSON.stringify(venuesPath)});`,
  `const { liveGate, DEFAULT_LIVE_POLICY } = require(${JSON.stringify(path.resolve(path.dirname(venuesPath), 'trade-live.cjs'))});`,
  "process.stdout.write(JSON.stringify({ refusal: liveGate('bitcoin', 50, DEFAULT_LIVE_POLICY, 0), proven: [...venues.PROVEN_ADAPTERS] }));",
].join('\n'));
const gateOut = JSON.parse(execFileSync(process.execPath, [gateScript], {
  env: { PATH: process.env.PATH, TRADING_MODE: 'live', KRAKEN_API_KEY: 'probe-key-not-real', KRAKEN_API_SECRET: 'probe-secret-not-real', TRADING_PROOF_FILE: proofFile },
  encoding: 'utf8',
  timeout: 30000,
}));
ok(gateOut.refusal === null && gateOut.proven.includes('kraken'), 'passes every gate once the adapter holds a recorded live proof');

ok(/no kraken market/i.test(liveGate('tron', 50, pol, 0)), 'refuses an asset Kraken does not list');
ok(/per-trade cap/.test(liveGate('bitcoin', 500, pol, 0)), 'refuses an order above 3x the per-trade cap');
ok(/daily loss cap/.test(liveGate('bitcoin', 50, pol, -100)), 'refuses new orders once the daily loss cap is hit');
restore();

// Paper is the default when the process is invoked without arming.
const { fileURLToPath } = await import('node:url');
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/trade-live.cjs');
const out = execFileSync(process.execPath, [script, '--dry-run', '--json'], {
  env: { PATH: process.env.PATH },
  encoding: 'utf8',
  timeout: 45000,
});
ok(/"mode": "paper"/.test(out), 'an unarmed invocation reports paper mode');
ok(!/"mode": "live"/.test(out), 'an unarmed invocation never reports a live fill');

// --dry-run plus --live must not sign. With a fake key present the pass reports live-dry-run,
// never live, and records no live fill.
const outDryLive = execFileSync(process.execPath, [script, '--dry-run', '--live', '--json'], {
  env: { PATH: process.env.PATH, TRADING_MODE: 'live', KRAKEN_API_KEY: 'probe-key-not-real', KRAKEN_API_SECRET: 'probe-secret-not-real' },
  encoding: 'utf8',
  timeout: 45000,
});
ok(/"mode": "live-dry-run"/.test(outDryLive), '--dry-run --live is reported as a dry run');
ok(!/"mode": "live"/.test(outDryLive), '--dry-run --live never signs an order');

console.log(`trade-live probe: ${checks}/${checks} checks pass`);
