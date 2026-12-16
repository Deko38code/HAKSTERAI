/* CLI killer probe — the run dies when the CLI exits (owner, 2026-11-30).
 *
 * Owner: "add cli killer when i or user exits cli kills pid for better
 * performance".
 *
 * What this pins:
 *
 *   1. the claude-cli lane spawns its child in its OWN process group and kills
 *      that group — signalling only the launcher would leave the worker alive;
 *   2. a consumer that stops early (quit / abort / dead socket) reaches the
 *      `finally`, which kills a child that is still running, with SIGKILL as the
 *      backstop and an unref'd timer so nothing holds the server's loop open;
 *   3. /api/agent/run checks the abort flag at the TOP of the stream loop, so a
 *      killed run stops on the next chunk instead of at the end of the answer;
 *   4. POST /api/agent/kill is signed-in only, and only ever kills runs owned by
 *      the caller — another account's runId answers killed:0 and is untouched;
 *   5. the run registry is cleaned up when the response closes;
 *   6. the TUI's abort() tells the server to stop the run by name before its
 *      socket closes, and the launcher kills its own bun child on exit/signals;
 *   7. FUNCTIONAL: a real detached child tree is killed by the same group-kill
 *      pattern the lane uses;
 *   8. FUNCTIONAL: breaking out of the REAL claude-cli stream mid-answer leaves
 *      no child behind (a stand-in `claude` on PATH proves the kill, not a mock
 *      of it).
 *
 * Run with node:
 *   node server/__smoke__/cli-killer-probe.mjs
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`  FAIL ${name} — ${err && err.message}`);
  }
};
const checkAsync = async (name, fn) => {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`  FAIL ${name} — ${err && err.message}`);
  }
};

const SERVER = fs.readFileSync(path.join(here, '..', 'src', 'index.js'), 'utf8');
const PROV = fs.readFileSync(path.join(here, '..', 'src', 'providers.js'), 'utf8');
const CLI = fs.readFileSync(path.join(here, '..', '..', 'cli', 'index.js'), 'utf8');
const STREAM = fs.readFileSync(path.join(here, '..', '..', 'cli', 'ui', 'src', 'hooks', 'useAgentStream.js'), 'utf8');

// ── 1. the lane owns its child's process group ───────────────────────────
check('the claude-cli child is spawned detached, in its own process group', () => {
  assert.match(PROV, /spawn\('claude', args, \{ env: claudeCliEnv\(\), detached: true \}\)/);
});
check('the lane kills the whole group, not just the launcher', () => {
  assert.match(PROV, /const killChildTree = \(signal\) => \{\s*try \{ process\.kill\(-child\.pid, signal\); \}/);
});
check('the turn backstop kills the group too, and sits above the lane bash budget', () => {
  // The backstop used to be a flat 120 s, which killed any turn whose bash
  // command legitimately ran longer than two minutes (§38.3, §46.1). It now
  // fires from CLI_TURN_TIMEOUT_MS and must stay ABOVE the lane's own 600 s
  // bash ceiling, or a long command could never finish.
  assert.match(PROV, /const CLI_TURN_TIMEOUT_MS = Math\.max\(Number\(process\.env\.HAKSTER_CLI_TURN_TIMEOUT_MS\) \|\| 0, 660000\)/);
  assert.match(PROV, /setTimeout\(\(\) => \{ timedOut = true; killChildTree\('SIGTERM'\); \}, CLI_TURN_TIMEOUT_MS\)/);
  assert.match(PROV, /BASH_MAX_TIMEOUT_MS: '600000'/);
  assert.ok(!/killChildTree\('SIGTERM'\); \}, 120000\)/.test(PROV), 'a flat 120 s turn kill is back');
  assert.match(PROV, /claude CLI turn timed out after/, 'a timeout is not reported as a timeout');
});

// ── 2. an early stop reaches the finally and kills the child ─────────────
check('the finally kills a child that is still running', () => {
  const finallyAt = PROV.indexOf('if (child.exitCode === null && child.signalCode === null) {');
  assert.ok(finallyAt !== -1, 'no early-exit kill in the lane finally');
  const block = PROV.slice(finallyAt, finallyAt + 420);
  assert.match(block, /killChildTree\('SIGTERM'\)/, 'no SIGTERM on the stopped turn');
  assert.match(block, /killChildTree\('SIGKILL'\)/, 'no SIGKILL backstop');
  assert.match(block, /hard\.unref\(\)/, 'the backstop timer would hold the event loop');
});

// ── 3. the run stops on the next chunk, not at the end of the answer ─────
check('the stream loop checks aborted at the top of every chunk', () => {
  const loopAt = SERVER.indexOf('for await (const chunk of stream) {');
  assert.ok(loopAt !== -1, 'the agent stream loop is gone');
  const head = SERVER.slice(loopAt, loopAt + 600);
  // First statement inside the loop body, before the steering block.
  const body = head.slice(head.indexOf('{') + 1);
  assert.match(body, /^\n\s*\/\/[^\n]*\n(\s*\/\/[^\n]*\n)*\s*if \(aborted\) break;/,
    'the loop does not break on abort');
});
check('the abort flag is declared before the kill handle closes over it', () => {
  const runRoute = SERVER.indexOf("app.post('/api/agent/run'");
  assert.ok(runRoute !== -1, 'the run route is gone');
  const declareAt = SERVER.indexOf('let aborted = false;', runRoute);
  const registerAt = SERVER.indexOf('agentRunKills.set(runId', runRoute);
  assert.ok(declareAt !== -1 && registerAt !== -1, 'the flag or the kill handle is missing');
  assert.ok(declareAt < registerAt,
    'the kill handle closes over a flag declared later — an early kill hits the TDZ');
});

// ── 4. the kill route is gated and scoped to the caller ───────────────────
check('POST /api/agent/kill exists and requires a signed-in caller', () => {
  assert.match(SERVER, /app\.post\('\/api\/agent\/kill', requireSignedIn, \(req, res\) => \{/);
});
check('a run is killed only when it belongs to the caller', () => {
  const routeAt = SERVER.indexOf("app.post('/api/agent/kill'");
  const body = SERVER.slice(routeAt, routeAt + 2000);
  assert.match(body, /entry\.userId && String\(entry\.userId\) === me/);
  assert.match(body, /if \(entry && entry\.userId && String\(entry\.userId\) === me\)/);
  assert.match(body, /killed:0|killed = 0/);
});
check('the no-id sweep is the caller\'s own runs only', () => {
  const routeAt = SERVER.indexOf("app.post('/api/agent/kill'");
  const body = SERVER.slice(routeAt, routeAt + 2000);
  assert.match(body, /const me = String\(\(req\.user && req\.user\.id\) \|\| ''\);/);
  assert.doesNotMatch(body, /agentRunKills\.clear\(\)/, 'a blanket clear would stop other accounts');
});

// ── 5. the registry is cleaned up when the response closes ───────────────
check('the kill handle is removed when the run ends', () => {
  assert.match(SERVER, /if \(agentRunKills\.has\(runId\)\) agentRunKills\.delete\(runId\);/);
});

// ── 6. the client halves ──────────────────────────────────────────────────
check('the TUI stops its run by name before the socket closes', () => {
  assert.match(STREAM, /\/api\/agent\/kill/);
  assert.match(STREAM, /body: JSON\.stringify\(\{ runId: killingRunId \}\)/);
});
check('the launcher kills its own bun child on exit, SIGHUP and SIGTERM', () => {
  assert.match(CLI, /process\.on\('exit', stopTuiChild\)/);
  assert.match(CLI, /process\.on\('SIGHUP', onSignalExit\)/);
  assert.match(CLI, /process\.on\('SIGTERM', onSignalExit\)/);
  assert.match(CLI, /if \(!childGone\(\)\) child\.kill\('SIGTERM'\)/);
});

// ── 7. FUNCTIONAL: the group kill really stops a child tree ──────────────
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitDead = async (pids, ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (pids.every((p) => !alive(p))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pids.every((p) => !alive(p));
};

await checkAsync('a detached child tree dies when its group is signalled', async () => {
  const child = spawn('bash', ['-c', 'sleep 60 & sleep 60'], { detached: true, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(alive(child.pid), true);
  try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  const dead = await waitDead([child.pid], 3000);
  assert.equal(dead, true, 'the process group survived SIGTERM');
});

// ── 8. FUNCTIONAL: the real lane leaves no child when the client quits ────
await checkAsync('breaking out of the real claude-cli stream kills its child', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-fake-claude-'));
  const pidFile = path.join(bin, 'pids');
  const fake = path.join(bin, 'claude');
  fs.writeFileSync(fake, [
    '#!/bin/sh',
    'cat > /dev/null',
    'sleep 60 &',
    `echo "$$ $!" > "${pidFile}"`,
    `echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"text":"first"}}}'`,
    'wait',
    '',
  ].join('\n'), { mode: 0o755 });

  const oldPath = process.env.PATH || '';
  process.env.PATH = `${bin}:${oldPath}`;
  process.env.HAKSTER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-killer-home-'));
  const providers = require('../src/providers.js');

  const stream = providers.chatStream({
    provider: 'claude-cli',
    model: 'deepseek-v4.1-flash:cloud',
    messages: [{ role: 'user', content: 'hello' }],
    system: 'probe',
  });

  let sawDelta = false;
  for await (const ev of stream) {
    if (ev && ev.type === 'delta') { sawDelta = true; break; } // the CLI quit mid-answer
  }
  process.env.PATH = oldPath;
  assert.equal(sawDelta, true, 'the stand-in claude never streamed — the lane did not spawn it');

  // The child writes its pids before it prints, so the file is there.
  const until = Date.now() + 2000;
  while (!fs.existsSync(pidFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(pidFile), true, 'the child never started');
  const pids = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number).filter(Boolean);
  assert.equal(pids.length, 2, `expected the shell and its sleep, got ${pids.join(',')}`);
  const dead = await waitDead(pids, 4000);
  assert.equal(dead, true, `child left running after the client stopped reading: ${pids.filter(alive).join(',')}`);

  fs.rmSync(bin, { recursive: true, force: true });
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
