/* CPU guard probe — the background guard (§38-adjacent, owner 2026-11-30).
 *
 * Owner: "the new cpu guard make work silently not show in others clis mine
 * users while agent is working do alerting and cutting cpu in background not in
 * cli leave the light heavy badge up top in cli".
 *
 * This probe drives the REAL module with an injected sampler (so the reading is
 * deterministic and this box's real load is irrelevant) and an injected alert
 * (so nothing is sent to Telegram). What it pins:
 *
 *   1. classification — hot on CPU, hot on load-per-core alone (iowait), ok
 *      below, `unknown` when nothing was measured (never a guessed zero);
 *   2. hysteresis — 70 % is hot while hot, ok when it was never hot;
 *   3. confirmation — one spike never alerts; the second consecutive sample does;
 *   4. alerting — exactly one owner alert on the hot crossing and one on the
 *      cool, and the cooldown suppresses a repeat hot inside 10 minutes;
 *   5. cutting CPU — `shouldDeferBackground()` is true only while hot, so our
 *      own background work holds its next cycle;
 *   6. boundaries — the module never kills, stops, reniced or spawns anything:
 *      no child_process, no process.kill, no renice, no other project's path;
 *   7. SILENCE — it writes to its own log and the owner's DM only; there is no
 *      CLI/transcript write path in it at all.
 *
 * Run with node (CommonJS module under test):
 *   node server/__smoke__/cpu-guard-probe.mjs
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Keep the guard's own log out of the real home before it is required.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-cpuguard-'));
process.env.HAKSTER_HOME = home;

const { createCpuGuard, classify, memoryPressure, sentence, THRESHOLDS } = require('../src/cpuGuard.js');
const SRC = fs.readFileSync(path.join(here, '..', 'src', 'cpuGuard.js'), 'utf8');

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

// ── 1. classification ─────────────────────────────────────────────────────
check('CPU 92 % is hot', () => assert.equal(classify({ cpuPct: 92, loadPerCore: 0.3 }), 'hot'));
check('idle CPU but 1.2× cores of load is hot (iowait is real load)', () => {
  assert.equal(classify({ cpuPct: 9, loadPerCore: 1.2 }), 'hot');
});
check('20 % on a quiet box is ok', () => assert.equal(classify({ cpuPct: 20, loadPerCore: 0.2 }), 'ok'));
check('nothing measured is unknown, never zero', () => {
  assert.equal(classify({}), 'unknown');
  assert.equal(classify(null), 'unknown');
});

// ── 2. hysteresis ─────────────────────────────────────────────────────────
check('70 % is hot while already hot, ok when it was never hot', () => {
  assert.equal(classify({ cpuPct: 70, loadPerCore: 0.2 }, 'hot'), 'hot');
  assert.equal(classify({ cpuPct: 70, loadPerCore: 0.2 }, 'ok'), 'ok');
});
check('thresholds match the CLI badge (85/65 %, 1.0×/0.8× cores)', () => {
  assert.equal(THRESHOLDS.hotPct, 85);
  assert.equal(THRESHOLDS.coolPct, 65);
  assert.equal(THRESHOLDS.hotLoadRatio, 1.0);
  assert.equal(THRESHOLDS.coolLoadRatio, 0.8);
});

// ── 2b. memory pressure — "catch CPU etc." (owner, 2026-11-30) ────────────
check('memoryPressure: little available RAM is critical', () => {
  assert.equal(memoryPressure({ availPct: 8 }), 'critical');
});
check('memoryPressure: heavy swap is critical even with RAM available', () => {
  assert.equal(memoryPressure({ availPct: 40, swapPct: 70 }), 'critical');
});
check('memoryPressure: a healthy box is ok, and this box\'s steady swap is ok', () => {
  assert.equal(memoryPressure({ availPct: 40, swapPct: 14 }), 'ok');
});
check('memoryPressure: nothing measured is unknown', () => {
  assert.equal(memoryPressure({}), 'unknown');
  assert.equal(memoryPressure(null), 'unknown');
});
check('memory thresholds are floors, not trends', () => {
  assert.equal(THRESHOLDS.memCriticalPct, 12);
  assert.equal(THRESHOLDS.swapCriticalPct, 60);
});
check('the CPU level stays badge-parity: memory pressure never moves it', () => {
  assert.equal(classify({ cpuPct: 10, loadPerCore: 0.1, availPct: 5, swapPct: 80 }), 'ok');
});

{
  let clock = Date.now();
  const alerts = [];
  const queue = [];
  const quiet = () => ({ at: new Date().toISOString(), cpuPct: 10, loadPerCore: 0.1, cores: 4, load1: 0.4, availPct: 40, swapPct: 10 });
  const g = createCpuGuard({
    sampler: () => queue.shift() || quiet(),
    alert: (kind) => alerts.push(kind),
    now: () => clock,
  });
  const pushMem = (availPct, swapPct = 10) => queue.push({ ...quiet(), availPct, swapPct });
  check('a single starved sample does not hold work yet (confirmation)', () => {
    pushMem(5);
    g.sample();
    assert.equal(g.shouldDeferBackground(), false);
  });
  check('the second starved sample holds background work; the CPU level stays ok', () => {
    pushMem(5);
    g.sample();
    assert.equal(g.isMemoryCritical(), true);
    assert.equal(g.shouldDeferBackground(), true);
    assert.equal(g.isHot(), false);
    assert.equal(alerts.filter((k) => k === 'mem-critical').length, 1);
  });
  check('memory recovery resumes background work and says so once', () => {
    pushMem(40); g.sample();
    pushMem(40); g.sample();
    assert.equal(g.shouldDeferBackground(), false);
    assert.equal(alerts.filter((k) => k === 'mem-clear').length, 1);
  });
  check('state() reports memory and a defer flag', () => {
    const s = g.state();
    assert.equal(typeof s.memory, 'object');
    assert.equal(s.memory.level, 'ok');
    assert.equal(s.defer, false);
  });
  check('holdIfBusy is false when quiet and counts a real hold when starved', () => {
    assert.equal(g.holdIfBusy('x'), false);
    pushMem(5); g.sample();
    pushMem(5); g.sample();
    assert.equal(g.holdIfBusy('memory-bank'), true);
    assert.equal(g.state().deferredTotal >= 1, true);
  });
}
check('the memory alert sentence carries measured numbers', () => {
  const text = sentence('mem-critical', { availMb: 320, totalMb: 7852, availPct: 4, swapPct: 72 });
  assert.match(text, /memory pressure/);
  assert.match(text, /320 MB available/);
  assert.match(text, /swap 72%/);
});

// ── 3–5. confirmation, alerting, deferral ─────────────────────────────────
function harness() {
  const readings = [];
  const alerts = [];
  let clock = Date.now();   // a realistic clock, so a fresh cooldown is honoured
  const guard = createCpuGuard({
    sampler: () => readings.shift() || { at: new Date().toISOString(), cpuPct: 10, loadPerCore: 0.1, cores: 4, load1: 0.4 },
    alert: (kind, text, reading) => { alerts.push({ kind, text, at: clock }); },
    now: () => clock,
  });
  const push = (cpuPct, loadPerCore = 0.2) => readings.push({
    at: new Date().toISOString(), cpuPct, loadPerCore, cores: 4, load1: loadPerCore * 4,
  });
  const advance = (ms) => { clock += ms; };
  return { guard, alerts, push, advance };
}

const h = harness();
check('a single hot sample never alerts (spike is smoothed)', () => {
  h.push(95);
  h.guard.sample();
  assert.equal(h.alerts.length, 0);
  assert.equal(h.guard.isHot(), false);
});
check('the second consecutive hot sample confirms and alerts once', () => {
  h.push(95);
  h.guard.sample();
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0].kind, 'hot');
  assert.equal(h.guard.isHot(), true);
});
check('while hot, background work is held', () => {
  assert.equal(h.guard.shouldDeferBackground(), true);
});
check('a repeat hot inside the 10-minute cooldown does not alert again', () => {
  h.push(95); h.guard.sample();   // still hot — no crossing
  h.advance(60_000);
  h.push(95); h.guard.sample();
  assert.equal(h.alerts.length, 1);
});
check('cooling writes one owner notice and resumes background work', () => {
  h.push(20, 0.2);
  h.guard.sample();
  h.push(20, 0.2);
  h.guard.sample();
  assert.equal(h.guard.isHot(), false);
  assert.equal(h.guard.shouldDeferBackground(), false);
  const cools = h.alerts.filter((a) => a.kind === 'cooled');
  assert.equal(cools.length, 1);
});
check('a new hot crossing after the cooldown alerts again', () => {
  h.advance(THRESHOLDS.alertCooldownMs + 1000);
  h.push(96); h.guard.sample();
  h.push(96); h.guard.sample();
  assert.equal(h.alerts.filter((a) => a.kind === 'hot').length, 2);
});
check('the alert sentence carries the measured numbers only', () => {
  const text = sentence('hot', { cpuPct: 93, load1: 5.2, cores: 4, availMb: 900 });
  assert.match(text, /CPU 93%/);
  assert.match(text, /load 5\.20 on 4 cores/);
  assert.match(text, /900 MB available/);
  const bare = sentence('hot', {});
  assert.match(bare, /CPU load/);
});

// ── 5b. the cut is measured, not asserted ─────────────────────────────────
check('noteDeferred counts each held cycle and shows it in state()', () => {
  const g = createCpuGuard({
    sampler: () => ({ at: new Date().toISOString(), cpuPct: 99, load1: 9, cores: 4, loadPerCore: 2.25, availMb: 500 }),
  });
  g.sample();
  g.sample();                       // two samples confirm hot
  assert.equal(g.isHot(), true);
  assert.equal(g.noteDeferred('security'), 1);
  assert.equal(g.noteDeferred('security'), 2);
  assert.equal(g.noteDeferred('gitExposure'), 1);
  const s = g.state();
  assert.equal(s.deferred.security, 2);
  assert.equal(s.deferred.gitExposure, 1);
  assert.equal(s.deferredTotal, 3);
});

check('every heavy background scheduler asks the guard before a cycle', () => {
  const direct = {
    security: 'src/security.js',
    gitExposure: 'src/gitExposure.js',
    kimchi: 'src/kimchiBot.js',
    bankSync: 'src/bankSync.js',
  };
  for (const [name, rel] of Object.entries(direct)) {
    const src = fs.readFileSync(path.join(here, '..', rel), 'utf8');
    assert.match(src, /shouldDeferBackground/, `${name} asks the guard`);
  }
  for (const name of ['security', 'gitExposure', 'kimchi']) {
    const src = fs.readFileSync(path.join(here, '..', direct[name]), 'utf8');
    assert.match(src, /noteDeferred/, `${name} records the hold`);
  }
  // These call the one-line `holdIfBusy` convenience instead.
  const viaHelper = {
    docsScrape: 'src/telegramBots.js',
    tokenAudit: 'src/agent/smart-router.js',
  };
  for (const [name, rel] of Object.entries(viaHelper)) {
    const src = fs.readFileSync(path.join(here, '..', rel), 'utf8');
    assert.match(src, /holdIfBusy/, `${name} asks the guard via holdIfBusy`);
  }
});

// ── 6–7. boundaries and silence (static) ──────────────────────────────────
check('the guard never kills, stops, reniced or spawns a process', () => {
  assert.doesNotMatch(SRC, /child_process/);
  assert.doesNotMatch(SRC, /process\.kill/);
  assert.doesNotMatch(SRC, /\bexecFile\b|\bspawn\(/);
  assert.doesNotMatch(SRC, /renice\s*\(/);
  assert.doesNotMatch(SRC, /parrot|junkalot|phantomide/i);
});
check('the guard has no CLI/transcript write path', () => {
  // No console, no stdout/stderr, no note hook — its only outputs are the log
  // file and the owner's own alert callback.
  assert.doesNotMatch(SRC, /\bconsole\.(log|warn|error)/);
  assert.doesNotMatch(SRC, /process\.stdout|process\.stderr/);
  assert.doesNotMatch(SRC, /agent\.note|say\(/);
});
check('the log it writes lives in this project only, and is bounded', () => {
  assert.match(SRC, /'logs', 'cpu-guard\.log'/);
  assert.match(SRC, /LOG_MAX_BYTES/);
});

// The guard's own log went to the throwaway home, never the real one.
check('its log was written under the injected home', () => {
  const log = path.join(home, 'haksterAi', 'logs', 'cpu-guard.log');
  assert.equal(fs.existsSync(log), true);
});

fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
