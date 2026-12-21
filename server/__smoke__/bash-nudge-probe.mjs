#!/usr/bin/env node
// bash-nudge-probe — proves the "silent bash" fix (owner, 2026-12-21:
// "the 5 min bash no output from server needs to always finish add nudges").
//
// The defect this pins: a shell command that prints nothing sent NOTHING at all
// while it ran. On a 5-minute build the caller saw one frozen tool card, so real
// work was indistinguishable from a hung server — and the only signal was the
// release notice at the end. Every executor now emits a heartbeat nudge (elapsed
// time + last real line) on an interval, and nothing about the command changes:
// over-budget work is still RELEASED to a job, never killed.
//
// Asserts, against the real executors:
//   1. agent toolExecutors.shell — a silent command nudges, then finishes with
//      its real output, never a timeout string
//   2. a chatty command is its own heartbeat: output arrives, nudges stay rare
//   3. providers exec_shell (streaming) — shell_nudge events reach the caller
//      and the command still completes
//   4. CLI runCmdStream — onNudge fires, stdout is intact, nothing is killed
//   5. over-budget work is still released and still finishes on its own
//
// Run: HAKSTER_SHELL_NUDGE_MS=1000 node server/__smoke__/bash-nudge-probe.mjs
process.env.HAKSTER_SHELL_NUDGE_MS = process.env.HAKSTER_SHELL_NUDGE_MS || '1000';

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('— loading the real executors —');
const agent = require(path.join(ROOT, 'server/src/agent/index.js'));
const { toolExecutors, setShellNudgeSink } = agent;
const { executeAgentTool } = require(path.join(ROOT, 'server/src/providers.js'));
const cliTools = require(path.join(ROOT, 'cli/tools.js'));
ok('toolExecutors.shell is exported', typeof toolExecutors?.shell === 'function');
ok('setShellNudgeSink is exported', typeof setShellNudgeSink === 'function');
ok('cli runCmdStream is exported', typeof cliTools.runCmdStream === 'function');

// ── 1. silent command through the agent executor ───────────────────────────
console.log('\n— 1. agent shell: a silent command nudges, then finishes —');
{
  const nudges = [];
  setShellNudgeSink((n) => nudges.push(n));
  const t0 = Date.now();
  const out = String(await toolExecutors.shell({
    command: 'sleep 5 && echo AGENT_SILENT_DONE',
    timeout: 60,
  }) || '');
  const secs = (Date.now() - t0) / 1000;
  setShellNudgeSink(null);
  ok('command ran to completion (~5s)', secs >= 4.8 && secs < 12, `${secs.toFixed(1)}s`);
  ok('real output came back', out.includes('AGENT_SILENT_DONE'), out.slice(0, 160));
  ok('nothing was killed or timed out', !/timeout|released to background/i.test(out), out.slice(0, 160));
  ok('nudges fired while it was silent', nudges.length >= 2, `${nudges.length} nudges`);
  ok('nudges carry elapsed time', nudges.every((n) => n.elapsed_ms > 0 && /^\d+:\d\d$/.test(n.elapsed || '')), JSON.stringify(nudges[0] || {}));
  ok('nudges admit there is no output yet', nudges.some((n) => n.silent === true), JSON.stringify(nudges[0] || {}));
  ok('the nudge names the budget', nudges.every((n) => !!n.budget));
  ok('the sink stops after completion', await (async () => {
    const before = nudges.length;
    await sleep(1500);
    return nudges.length === before;
  })());
}

// ── 2. chatty command: output is its own heartbeat ─────────────────────────
console.log('\n— 2. agent shell: a chatty command barely needs nudges —');
{
  const nudges = [];
  setShellNudgeSink((n) => nudges.push(n));
  const out = String(await toolExecutors.shell({
    command: 'for i in 1 2 3 4; do echo tick $i; sleep 1; done',
    timeout: 60,
  }) || '');
  setShellNudgeSink(null);
  ok('all four ticks arrived', /tick 4/.test(out), out.slice(0, 160));
  ok('nudges stayed rare', nudges.length <= 2, `${nudges.length} nudges`);
}

// ── 3. providers exec_shell streaming path ─────────────────────────────────
console.log('\n— 3. exec_shell streaming: shell_nudge reaches the caller —');
{
  const events = [];
  const t0 = Date.now();
  const out = await executeAgentTool(
    'exec_shell',
    { command: 'sleep 4; echo PROVIDER_SILENT_DONE', timeout_ms: 30000 },
    ROOT, 'ollama', null, (ev) => events.push(ev),
  );
  const secs = (Date.now() - t0) / 1000;
  const nudges = events.filter((e) => e.type === 'shell_nudge');
  ok('the call completed on its own', secs >= 3.8 && secs < 15, `${secs.toFixed(1)}s`);
  ok('real output came back', /PROVIDER_SILENT_DONE/.test(out), String(out).slice(0, 160));
  ok('the stream opened', events.some((e) => e.type === 'shell_start'));
  ok('the stream closed cleanly', events.some((e) => e.type === 'shell_end'), events.map((e) => e.type).join(','));
  ok('nudges fired mid-flight', nudges.length >= 2, `${nudges.length}: ${events.map((e) => e.type).join(',')}`);
  ok('nudges carry elapsed + silent flag', nudges.every((e) => e.elapsed_ms > 0 && e.silent === true), JSON.stringify(nudges[0] || {}));
  ok('nudges never claim to be command output', nudges.every((e) => !('data' in e)));
  ok('a nudge names the release budget, never a kill', nudges.every((e) => /never killed/.test(e.note || '')), nudges[0]?.note);
}

// ── 4. CLI runCmdStream ────────────────────────────────────────────────────
console.log('\n— 4. CLI runCmdStream: onNudge fires, output intact —');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-cli-'));
  const nudges = [];
  const t0 = Date.now();
  const res = await cliTools.runCmdStream('sleep 4; echo CLI_SILENT_DONE', dir, 30000, { onNudge: (n) => nudges.push(n) });
  const secs = (Date.now() - t0) / 1000;
  ok('the CLI call finished on its own', secs >= 3.8 && secs < 15, `${secs.toFixed(1)}s`);
  ok('stdout is intact', /CLI_SILENT_DONE/.test(res.stdout || ''), String(res.stdout || '').slice(0, 120));
  ok('not flagged as released', !res.running);
  ok('onNudge fired while silent', nudges.length >= 2, `${nudges.length} nudges`);
  ok('nudges describe liveness, not work', nudges.every((n) => /still running/i.test(n.note || '')), nudges[0]?.note);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 5. over-budget is still released, and still finishes ───────────────────
console.log('\n— 5. over-budget work is released, never killed, and still finishes —');
{
  const marker = path.join(os.tmpdir(), `nudge-release-${Date.now()}.txt`);
  const t0 = Date.now();
  const out = String(await toolExecutors.shell({
    command: `sleep 4 && echo RELEASE_MARKER > ${marker}`,
    timeout: 1,
  }) || '');
  const secs = (Date.now() - t0) / 1000;
  ok('the call returned at its budget', secs < 3.5, `${secs.toFixed(1)}s`);
  ok('it read as running, not failed', /exit_code: running/.test(out), out.slice(0, 200));
  ok('it names the job and its log', /background job bg_/.test(out) && /Log: .+\.log/.test(out), out.slice(0, 240));
  await sleep(6000);
  ok('the released work really finished', fs.existsSync(marker));
  try { fs.rmSync(marker, { force: true }); } catch (_) {}
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
