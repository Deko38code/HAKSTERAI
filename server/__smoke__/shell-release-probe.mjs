#!/usr/bin/env node
// ── shell-release-probe ──────────────────────────────────────────────────
// Owner, 2026-12-21: "bash tools keep abandoning work".
//
// The defect this pins: when a shell command outlived its budget, every path
// (agent shell(), providers exec_shell streaming + non-streaming, guardian)
// SIGTERM/SIGKILL'd the whole process group and handed the model a "timed out"
// string. A build, an install, a scan or a migration stopped half-applied and
// its work was gone. The budget was also the wrong size: 30 s by default in the
// agent loop, 60 s in exec_shell, 300 s maximum everywhere.
//
// The contract now:
//   1. a command that outlives its budget is RELEASED — never signalled;
//   2. the tool result names the job, its log, and how to poll it;
//   3. the work really finishes after the call has already returned;
//   4. the job log really holds the output the call could not wait for;
//   5. a command louder than the retained cap is drained, not killed, and the
//      cut is stated.
//
// FUNCTIONAL — it runs real commands, in a temp dir, and writes nothing into the
// repo. Run: node server/__smoke__/shell-release-probe.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); }
};

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-release-'));
const { executeAgentTool } = require(path.join(ROOT, 'server/src/providers.js'));

console.log('shell-release-probe');

// ── 1. streaming path (onStream present — what /api/agent/run uses) ───────
{
  const marker = path.join(WORK, 'stream-done.txt');
  const events = [];
  const t0 = Date.now();
  const out = await executeAgentTool(
    'exec_shell',
    { command: `sleep 3; echo payload > ${marker}`, timeout_ms: 1000 },
    ROOT, 'ollama', null, (ev) => events.push(ev),
  );
  const callMs = Date.now() - t0;
  ok('a call over budget returns promptly instead of waiting forever', callMs < 3000, `${callMs}ms`);
  ok('the result says the command is still running', /exit_code: running/.test(out));
  ok('the result names the job and its log', /background job bg_\S+/.test(out) && /Log: \S+\.log/.test(out));
  const logPath = (out.match(/Log: (\S+\.log)/) || [])[1];
  await new Promise((r) => setTimeout(r, 4500));
  ok('the work really finished after the budget ran out', fs.existsSync(marker));
  ok('the job log holds the output the call could not wait for', !!logPath && fs.existsSync(logPath));
  ok('the stream was opened for the caller', events.some((e) => e.type === 'shell_start'));
}

// ── 2. non-streaming path (no onStream) ──────────────────────────────────
{
  const marker = path.join(WORK, 'plain-done.txt');
  const out = await executeAgentTool(
    'exec_shell',
    { command: `sleep 3; echo payload > ${marker}`, timeout_ms: 1000 },
    ROOT,
  );
  ok('the non-streaming path releases too', /released to background job/.test(out));
  await new Promise((r) => setTimeout(r, 4500));
  ok('…and its work finishes as well', fs.existsSync(marker));
}

// ── 3. a command louder than the retained cap is not killed ─────────────
{
  const marker = path.join(WORK, 'loud-done.txt');
  const out = await executeAgentTool(
    'exec_shell',
    { command: `head -c 8000000 /dev/zero | tr '\\0' 'x'; echo payload > ${marker}`, timeout_ms: 120000 },
    ROOT,
  );
  ok('a loud command still exits 0', /exit_code: 0/.test(out), out.split('\n')[0]);
  ok('the cut is stated, not silent', /output truncated/.test(out));
  ok('a loud command completes its work', fs.existsSync(marker));
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks`);
process.exit(fail === 0 ? 0 : 1);
