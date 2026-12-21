#!/usr/bin/env node
// bash-timeout-clamp-probe — proves the "bash timing out" fix on the live executor.
//
// The bug (owner, 2026-12-21: "fix bash timing out"): the `shell`/`exec_shell`
// executor in server/src/agent/index.js crushed the budget to 15 s for ANY
// command that merely CONTAINED grep/rg/find/fd/locate — or any `ls` with a
// path in it. So an ordinary chain
//     grep-anything && npm test
//     ls /home/ghost/... && node -c f.js
// was handed off / killed after 15 s no matter what budget the caller asked
// for. A search that only *appears* inside a chain is not a search call: the
// long part is the work.
//
// This probe drives the real exported `toolExecutors.shell` and asserts:
//   1. a chain that mentions grep keeps the caller's budget (completes)
//   2. a chain that starts with `ls <path>` keeps the caller's budget
//   3. a bare search still finishes and returns real output
//   4. an over-budget command is still RELEASED, never killed
//
// Run: node server/__smoke__/bash-timeout-clamp-probe.mjs
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const require = createRequire(import.meta.url);

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); }
};

console.log('— loading the real executor —');
const { toolExecutors } = require(path.join(ROOT, 'server/src/agent/index.js'));
ok('toolExecutors.shell is exported', typeof toolExecutors?.shell === 'function');

// A ~20 s chain. The old 15 s clamp handed this off before it could finish.
const CHAIN = (marker) => `echo "grep" >/dev/null && sleep 20 && echo ${marker}`;

console.log('\n— 1. grep word inside a chain keeps the caller budget (60 s) —');
{
  const t0 = Date.now();
  const out = String(await toolExecutors.shell({ command: CHAIN('GREP_CHAIN_DONE'), timeout: 60 }) || '');
  const secs = (Date.now() - t0) / 1000;
  ok('ran past the old 15 s clamp', secs >= 19, `${secs.toFixed(1)}s`);
  ok('completed instead of being released', out.includes('GREP_CHAIN_DONE'), out.slice(0, 160));
  ok('no release/timeout notice', !/released to background|\[timeout after/i.test(out), out.slice(0, 160));
}

console.log('\n— 2. `ls <path>` at the start of a chain keeps the caller budget —');
{
  const t0 = Date.now();
  const out = String(await toolExecutors.shell({
    command: `ls ${ROOT} >/dev/null && sleep 20 && echo LS_CHAIN_DONE`,
    timeout: 60,
  }) || '');
  const secs = (Date.now() - t0) / 1000;
  ok('ran past the old 15 s clamp', secs >= 19, `${secs.toFixed(1)}s`);
  ok('completed instead of being released', out.includes('LS_CHAIN_DONE'), out.slice(0, 160));
}

console.log('\n— 3. a bare search still returns real hits —');
{
  const out = String(await toolExecutors.shell({
    command: `rg -n --no-ignore "releaseShellJob" ${path.join(ROOT, 'server/src')}`,
    timeout: 120,
  }) || '');
  ok('bare rg produced matches', /releaseShellJob/.test(out), out.slice(0, 200));
  ok('bare rg was not released', !/released to background/i.test(out), out.slice(0, 200));
}

console.log('\n— 4. over-budget work is released, never killed —');
{
  const marker = `KEEPALIVE_${Date.now()}`;
  const logDir = path.join(process.env.HOME || '/home/ghost', '.hakster', 'jobs');
  const before = new Set(fs.existsSync(logDir) ? fs.readdirSync(logDir) : []);
  const t0 = Date.now();
  const out = String(await toolExecutors.shell({
    command: `sleep 4 && echo ${marker}`,
    timeout: 1,
  }) || '');
  const secs = (Date.now() - t0) / 1000;
  ok('returned promptly at its 1 s budget', secs < 3.5, `${secs.toFixed(1)}s`);
  ok('read as running, not failed', /exit_code: running/.test(out), out.slice(0, 200));
  ok('handed off with a log path', /released to background job bg_/.test(out) && /Log: .+\.log/.test(out), out.slice(0, 240));
  const after = fs.readdirSync(logDir).filter((f) => !before.has(f));
  ok('a job log was created', after.length >= 1, after.join(','));
  // The released job must still be alive and must finish on its own.
  await new Promise((r) => setTimeout(r, 6000));
  const logPath = path.join(logDir, after[0] || '');
  const body = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  ok('the released command kept running and finished', body.includes(marker), body.slice(-200));
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
