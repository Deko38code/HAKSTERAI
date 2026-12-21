#!/usr/bin/env node
// ── agent-disconnect-reap-probe ──────────────────────────────────────────
// The defect (measured 2026-12-05): the TUI abandons a silent run at 5 min
// while /api/agent/run keeps its `claude -p` child for 10 min idle / 45 min
// hard, and admitStreamingRun returns the gate slot the moment the response
// closes. Nothing killed the child, so each abandoned turn left a 250–650 MB
// tree alive while the next request was admitted on the freed slot. Six
// children and 4.3 GB of swap later the box was in D state and every turn
// timed out.
//
// This probe pins the two halves of the fix:
//   1. a bare launcher kill leaves the worker running (the old bug), while
//   2. a process-group kill reaches the whole tree, and
//   3. server/src/index.js wires the reaper to res close / req abort and
//      spawns detached so that group kill is possible.
//
// Read-only against the source; it never touches the running server.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src', 'index.js');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitGone = async (pid, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
};

// A launcher that starts a long-lived worker, so the tree is launcher → worker.
// `claude` is exactly this shape (a wrapper around a node process).
const TREE = `node -e "require('child_process').spawn('sleep',['300'],{stdio:'ignore'}); setTimeout(()=>{},300000)"`;

const launchTree = () => new Promise((resolve, reject) => {
  const child = spawn('bash', ['-c', TREE], { detached: true, stdio: 'ignore' });
  child.on('error', reject);
  setTimeout(() => resolve(child), 400);
});

const workersOf = (parentPid) => {
  // the grandchild `sleep` under the launcher
  const out = spawn('bash', ['-c', `pgrep -P ${parentPid} sleep || true`]);
  let s = '';
  out.stdout.on('data', (d) => { s += d; });
  return new Promise((res) => out.on('close', () => res(s.trim().split(/\s+/).filter(Boolean).map(Number))));
};

console.log('agent-disconnect-reap-probe');

// 1) launcher-only kill leaves the worker alive — proves the old bug is real
{
  const child = await launchTree();
  const workers = await workersOf(child.pid);
  check('a launcher spawns a worker (tree exists)', workers.length > 0, `workers=${workers.join(',') || 'none'}`);
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  const workerLived = workers.some((w) => alive(w));
  check('bare launcher kill leaves the worker running (the defect)', workerLived);
  // clean up this probe's own tree so it does not leak
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
  for (const w of workers) { try { process.kill(w, 'SIGKILL'); } catch { /* gone */ } }
}

// 2) group kill reaches the whole tree — the fix
{
  const child = await launchTree();
  const workers = await workersOf(child.pid);
  check('second tree spawned', workers.length > 0);
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  const gone = await waitGone(child.pid);
  check('process-group SIGTERM ends the launcher', gone);
  const workersGone = await Promise.all(workers.map((w) => waitGone(w)));
  check('process-group SIGTERM ends the worker too', workersGone.every(Boolean));
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
}

// 3) the source carries the wiring
{
  const src = readFileSync(SRC, 'utf8');
  check("agent run spawns detached (a group can be signalled)",
    /spawn\('claude', args, \{ cwd: workDir, env: claudeCliEnv\(\), detached: true \}\)/.test(src));
  check('killRun signals the process group with a child fallback',
    src.includes('process.kill(-child.pid, signal)') && src.includes('killRun = (reason)'));
  check('res close reaches the disconnect reaper',
    /res\.on\('close', reapOnClientGone\)/.test(src));
  check('req abort reaches the disconnect reaper',
    /req\.on\('aborted', reapOnClientGone\)/.test(src));
  check('reaper is a no-op once the child has exited',
    /reapOnClientGone = \(\) => \{\s*\n\s*if \(child\.exitCode !== null \|\| child\.signalCode !== null\) return;/.test(src));
  // Owner, 2026-12-21: "bash tools keep abandoning work". An instant kill on a
  // dropped socket threw away a command that was still working, so the kill is
  // now deferred behind a grace window — bounded to ONE orphaned turn, so the
  // 2026-12-05 stacking defect cannot come back. An operator's own stop is the
  // named /api/agent/kill and stays instant.
  check('a dropped socket gets a grace window instead of an instant kill',
    /const DISCONNECT_GRACE_MS = Math\.max\(0, Number\(process\.env\.HAKSTER_DISCONNECT_GRACE_MS\) \|\| 600000\)/.test(src));
  check('at most one orphaned turn may outlive its client',
    /if \(DISCONNECT_GRACE_MS === 0 \|\| orphans\.size >= 1\)/.test(src));
  check('the grace kill never touches a turn that already ended',
    /child\.exitCode === null && child\.signalCode === null/.test(src));
  check('a closed socket is never written to again',
    /try \{ res\.write = \(\) => true; \} catch/.test(src));
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail === 0 ? 0 : 1);
