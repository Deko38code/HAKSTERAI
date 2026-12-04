/* The CPU load flag (§38-adjacent surface work).
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 * Owner, 2026-11-30 (amended): "the new cpu guard make work silently not show in
 * others clis mine users while agent is working do alerting and cutting cpu in
 * background not in cli leave the light heavy badge up top in cli".
 *
 * Pinned here:
 *   1. the thresholds have hysteresis — entering hot takes more than leaving it,
 *      so a box hovering near the line cannot flap badge-hot/badge-cold;
 *   2. a high load with a low CPU is hot too (iowait is real load), and a
 *      machine with no reading at all is `unknown`, never a guessed zero;
 *   3. the badge only draws for hot/busy/light, with the right colours;
 *   4. the hook confirms a state over more than one sample, so a one-second
 *      spike never changes the badge, and it samples on its own interval;
 *   5. SILENT: the hook writes nothing into the transcript — no alarm sentence
 *      on the way up and none on the way down — and App passes no note to it.
 *      The alerting lives in the server's background guard, not in a CLI.
 *   6. App.jsx wires the badge beside cpu/ram and the hook to the header.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CPU_ALARM, cpuBadge, cpuLevel, isHot } from '../src/utils/cpuAlarm.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(here, '..', 'src', 'App.jsx');
const HOOK = path.join(here, '..', 'src', 'hooks', 'useCpuAlarm.js');
const UTIL = path.join(here, '..', 'src', 'utils', 'cpuAlarm.js');
const appSrc = fs.readFileSync(APP, 'utf8');
const hookSrc = fs.readFileSync(HOOK, 'utf8');
const utilSrc = fs.readFileSync(UTIL, 'utf8');

const host = (cpuPct, load1, cores = 4) => ({ cpuPct, load1, cores });

test('an idle box reads light; a busy one is busy; a loaded one is hot', () => {
  assert.equal(cpuLevel(host(5, 0.2)), 'light');
  assert.equal(cpuLevel(host(0, 0.05)), 'light');
  assert.equal(cpuLevel(host(75, 1.6)), 'busy');
  assert.equal(cpuLevel(host(90, 0.5)), 'hot');
});

test('a half-busy desktop is NOT hot and never says CPU HOT', () => {
  // The exact reading that provoked the fix (owner, 2026-12-05): 4 cores,
  // cpu 50 %, load 5.81 — a browser, the CLI and an editor running. It was
  // flagged ⚠ CPU HOT while the cpu number beside it was green.
  const reading = host(50, 5.81);
  assert.equal(isHot(reading), false);
  assert.equal(cpuLevel(reading), 'light');
  assert.equal(cpuBadge(cpuLevel(reading)).text, '✓ light');
  assert.equal(cpuBadge(cpuLevel(reading)).fg, 'green');
});

test('load alone can make it hot, but only a real queue does', () => {
  // Near-idle CPU and TWO queued tasks per core: that is saturation, not a
  // desktop doing three things at once.
  assert.equal(cpuLevel(host(12, 8.4)), 'hot');
  assert.equal(isHot(host(12, 8.4)), true);
  // Same load on 16 cores is not hot.
  assert.equal(isHot(host(12, 8.4, 16)), false);
  // One runnable task per core is a working box, not an alarm.
  assert.equal(isHot(host(12, 4.0)), false);
});

test('hysteresis: once hot it stays hot until it is really cool', () => {
  assert.equal(CPU_ALARM.coolPct < CPU_ALARM.hotPct, true);
  assert.equal(CPU_ALARM.coolLoadRatio < CPU_ALARM.hotLoadRatio, true);
  // 70 % is below the 85 % entry but above the 65 % exit.
  assert.equal(cpuLevel(host(70, 0.4), 'hot'), 'hot');
  assert.equal(cpuLevel(host(70, 0.4), null), 'busy');
  // Below the exit thresholds it is out — and a comfortable box is green.
  assert.equal(cpuLevel(host(60, 0.4), 'hot'), 'light');
  assert.equal(cpuLevel(host(60, 0.4), null), 'light');
});

test('a machine with no reading is unknown, never zero', () => {
  assert.equal(cpuLevel(null), 'unknown');
  assert.equal(cpuLevel({}), 'unknown');
  assert.equal(cpuLevel({ cpuPct: null, load1: null, cores: 4 }), 'unknown');
  assert.equal(cpuBadge('unknown'), null);
  // There is no neutral band any more: every measured state is badged, so the
  // reading and the badge are always the same colour.
  assert.equal(cpuLevel(host(45, 0.4)), 'light');
  assert.equal(cpuBadge(cpuLevel(host(45, 0.4))).fg, 'green');
});

test('Windows: no real load average — the CPU percentage decides alone', () => {
  // useHostStats reports load1 null on win32, not a fabricated 0.
  assert.equal(cpuLevel({ cpuPct: 95, load1: null, cores: 8 }), 'hot');
  assert.equal(cpuLevel({ cpuPct: 10, load1: null, cores: 8 }), 'light');
  assert.equal(cpuLevel({ cpuPct: 45, load1: null, cores: 8 }), 'light');
});

test('the badge is short, coloured, and only for a real state', () => {
  const hot = cpuBadge('hot');
  assert.equal(hot.text, '⚠ CPU HOT');
  assert.equal(hot.fg, 'red');
  const busy = cpuBadge('busy');
  assert.equal(busy.text, '◔ busy');
  assert.equal(busy.fg, 'yellow');
  const light = cpuBadge('light');
  assert.equal(light.text, '✓ light');
  assert.equal(light.fg, 'green');
});

test('the hook confirms over more than one sample and samples on its own clock', () => {
  assert.equal(CPU_ALARM.confirmSamples >= 2, true, 'a one-second spike must not change the badge');
  assert.match(hookSrc, /setInterval\(evaluate/);
  assert.match(hookSrc, /cpuLevel\(h, prev\)/);
  // The confirmed level is the only thing it publishes.
  assert.match(hookSrc, /setLevel\(next\)/);
});

test('the flag is SILENT — the hook writes nothing into the transcript', () => {
  // No alarm sentence anywhere on this surface: not in the hook, not in the
  // util. The measured sentence is the server guard's, and it goes to
  // logs/cpu-guard.log and the owner's DM — never a CLI transcript.
  assert.doesNotMatch(hookSrc, /say\(/);
  assert.doesNotMatch(hookSrc, /cpuAlarmText/);
  assert.doesNotMatch(hookSrc, /noteRef/);
  assert.doesNotMatch(utilSrc, /cpuAlarmText/);
  assert.doesNotMatch(utilSrc, /hold heavy work/);
  // And App passes no note into the hook.
  assert.match(appSrc, /const cpuStateLevel = useCpuAlarm\(host\);/);
  assert.doesNotMatch(appSrc, /useCpuAlarm\(host, agent\.note\)/);
});

test('App.jsx wires the flag beside cpu/ram and the hook to the header', () => {
  assert.match(appSrc, /import useCpuAlarm from '\.\/hooks\/useCpuAlarm\.js';/);
  assert.match(appSrc, /import \{ cpuBadge, cpuLevel \} from '\.\/utils\/cpuAlarm\.js';/);
  assert.match(appSrc, /const cpuFlag = cpuBadge\(/);
  assert.match(appSrc, /\.\.\.cpuFlagParts,/);
  assert.match(appSrc, /\.\.\.cpuFlagTerse,/);
});

test('the badge and the cpu reading share ONE classification', () => {
  // The number, its bar and the flag are coloured from the confirmed level, so
  // a green reading can never sit beside a red CPU HOT (owner, 2026-12-05).
  assert.match(appSrc, /const cpuFlagLevel = cpuStateLevel/);
  assert.match(appSrc, /const cpuFlag = cpuBadge\(cpuFlagLevel\);/);
  assert.match(appSrc, /cpu: cpuFg,/);
  // The colour of the reading is derived from the level, not from cpuPct alone.
  assert.doesNotMatch(appSrc, /cpu: heatFg\(host && host\.cpuPct\)/);
});
