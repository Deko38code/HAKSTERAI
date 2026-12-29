#!/usr/bin/env node
'use strict';
// run-guarded.cjs — run a long command with a heartbeat and a hard timeout.
//
// Why this exists: `astro build` can take many minutes on this box, and a bare
// foreground run silently hits the shell/tool timeout with no output and no
// exit code, which reads exactly like a hang. This wrapper:
//   - prints a "still running" line every 15s, so a long job is visibly alive
//   - enforces a hard timeout and kills the whole process group (no orphaned
//     astro/esbuild children left holding dist/ or a port)
//   - exits 124 on timeout, the child's own code otherwise
//
// Usage:
//   node scripts/run-guarded.cjs --timeout 900 --label "astro build" -- npm run build
//   node scripts/run-guarded.cjs -- npm run build          (default 600s)
//
// Detached mode — for any job that can outlive one shell call (the reason a
// foreground build kept hitting the tool timeout):
//   node scripts/run-guarded.cjs --detach --log logs/astro-build.log -- npm run build
// It re-launches THIS script (without --detach) as a detached child whose stdout
// and stderr go to the log, prints the pid + log path, and returns in ~10ms. The
// child keeps the heartbeat and hard timeout, so nothing is orphaned.
//
// Nothing here reads or writes project state; it only supervises a child.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) {
  console.error('usage: node scripts/run-guarded.cjs [--timeout SECONDS] [--label TEXT] -- <command> [args...]');
  process.exit(2);
}

const command = argv[sep + 1];
const commandArgs = argv.slice(sep + 2);
const label = flag('label', `${command} ${commandArgs.join(' ')}`.trim());
const timeoutSeconds = Math.max(5, Number(flag('timeout', 600)) || 600);
const heartbeatMs = Math.max(1000, Number(flag('heartbeat', 15)) || 15) * 1000;

const startedAt = Date.now();
const stamp = () => `${Math.round((Date.now() - startedAt) / 1000)}s`;
const note = (text) => process.stderr.write(`[guard ${stamp()}] ${text}\n`);

// --detach: hand the supervised run to the background and return immediately.
// The child is this same script without --detach, so heartbeat + hard timeout
// still apply; only the parent's lifetime changes.
if (argv.includes('--detach')) {
  const logArg = flag('log', '');
  const logPath = path.resolve(logArg || path.join('logs', `guarded-${Date.now()}.log`));
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const out = fs.openSync(logPath, 'a');
  const passthrough = argv.filter((a, i) => {
    if (a === '--detach') return false;
    if (a === '--log') return false;
    if (i > 0 && argv[i - 1] === '--log') return false;
    return true;
  });
  const child = spawn(process.execPath, [__filename, ...passthrough], {
    cwd: process.cwd(),
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);
  const pidFile = logPath.replace(/\.log$/, '') + '.pid';
  try { fs.writeFileSync(pidFile, String(child.pid)); } catch { /* pid file is a convenience */ }
  process.stdout.write(
    `[guard] detached: ${label}\n[guard] pid: ${child.pid}\n[guard] log: ${logPath}\n` +
    `[guard] follow: tail -f ${logPath}   stop: kill -TERM -${child.pid}\n`
  );
  process.exit(0);
}

note(`start: ${label} (hard timeout ${timeoutSeconds}s)`);

// detached: own process group, so a timeout kills the build AND its children.
const child = spawn(command, commandArgs, {
  stdio: ['ignore', 'pipe', 'pipe'],
  cwd: process.cwd(),
  env: process.env,
  detached: true,
});

child.stdout.on('data', (chunk) => process.stdout.write(chunk));
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

const heartbeat = setInterval(() => {
  note(`still running: ${label} — ${stamp()} elapsed (timeout ${timeoutSeconds}s)`);
}, heartbeatMs);
heartbeat.unref();

let done = false;
let timedOut = false;
function finish(code, reason) {
  if (done) return;
  done = true;
  clearInterval(heartbeat);
  clearTimeout(hardTimer);
  if (reason) note(reason);
  process.exit(code);
}

const hardTimer = setTimeout(() => {
  timedOut = true;
  note(`TIMEOUT after ${timeoutSeconds}s — killing ${label}`);
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
  // Give it a moment to flush, then make sure it is really gone.
  setTimeout(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    finish(124, `killed: ${label} exceeded ${timeoutSeconds}s`);
  }, 5000).unref();
}, timeoutSeconds * 1000);

child.on('error', (err) => finish(127, `could not start ${command}: ${err.message}`));
child.on('exit', (code, signal) => {
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  // A kill we sent ourselves is a timeout (124), not an unexplained signal.
  if (timedOut) return finish(124, `timeout kill confirmed after ${seconds}s: ${label}`);
  if (signal) return finish(128, `killed by ${signal} after ${seconds}s`);
  finish(code === null ? 1 : code, `exit ${code} after ${seconds}s: ${label}`);
});
