/* The CPU load alarm (§38-adjacent surface work).
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 *
 * Pinned here:
 *   1. the thresholds have hysteresis — entering hot takes more than leaving it,
 *      so a box hovering near the line cannot flap alarm/cool/alarm;
 *   2. a high load with a low CPU is hot too (iowait is real load), and a
 *      machine with no reading at all is `unknown`, never a guessed zero;
 *   3. the badge only draws for hot/busy/light, with the right colours;
 *   4. the alarm sentence carries only figures that were measured;
 *   5. the hook confirms a state over more than one sample, so a one-second
 *      spike is never announced, and it samples on its own interval (the host
 *      hook stops republishing when a value stops moving);
 *   6. App.jsx wires both the badge and the hook.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CPU_ALARM, cpuAlarmText, cpuBadge, cpuLevel, isHot } from '../src/utils/cpuAlarm.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(here, '..', 'src', 'App.jsx');
const HOOK = path.join(here, '..', 'src', 'hooks', 'useCpuAlarm.js');
const appSrc = fs.readFileSync(APP, 'utf8');
const hookSrc = fs.readFileSync(HOOK, 'utf8');

const host = (cpuPct, load1, cores = 4) => ({ cpuPct, load1, cores });

test('an idle box reads light; a busy one is busy; a loaded one is hot', () => {
  assert.equal(cpuLevel(host(5, 0.2)), 'light');
  assert.equal(cpuLevel(host(0, 0.05)), 'light');
  assert.equal(cpuLevel(host(65, 0.9)), 'busy');
  assert.equal(cpuLevel(host(90, 0.5)), 'hot');
});

test('load alone can make it hot — iowait is real load', () => {
  // Idle CPU, but 4.5 runnable/uninterruptible tasks on 4 cores.
  assert.equal(cpuLevel(host(12, 4.5)), 'hot');
  assert.equal(isHot(host(12, 4.5)), true);
  // Same load on 16 cores is not hot.
  assert.equal(isHot(host(12, 4.5, 16)), false);
});

test('hysteresis: once hot it stays hot until it is really cool', () => {
  assert.equal(CPU_ALARM.coolPct < CPU_ALARM.hotPct, true);
  assert.equal(CPU_ALARM.coolLoadRatio < CPU_ALARM.hotLoadRatio, true);
  // 70 % is below the 85 % entry but above the 65 % exit.
  assert.equal(cpuLevel(host(70, 0.4), 'hot'), 'hot');
  assert.equal(cpuLevel(host(70, 0.4), null), 'busy');
  // Below the exit thresholds it is out.
  assert.equal(cpuLevel(host(60, 0.4), 'hot'), 'busy');
  assert.equal(cpuLevel(host(60, 0.4), null), 'busy');
});

test('a machine with no reading is unknown, never zero', () => {
  assert.equal(cpuLevel(null), 'unknown');
  assert.equal(cpuLevel({}), 'unknown');
  assert.equal(cpuLevel({ cpuPct: null, load1: null, cores: 4 }), 'unknown');
  assert.equal(cpuBadge('unknown'), null);
  assert.equal(cpuBadge('ok'), null);
});

test('Windows: no real load average — the CPU percentage decides alone', () => {
  // useHostStats reports load1 null on win32, not a fabricated 0.
  assert.equal(cpuLevel({ cpuPct: 95, load1: null, cores: 8 }), 'hot');
  assert.equal(cpuLevel({ cpuPct: 10, load1: null, cores: 8 }), 'light');
  assert.equal(cpuLevel({ cpuPct: 45, load1: null, cores: 8 }), 'ok');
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

test('the alarm sentence carries only figures that were measured', () => {
  const hot = cpuAlarmText('hot', host(93, 5.2));
  assert.match(hot, /CPU 93%/);
  assert.match(hot, /load 5\.20 on 4 cores/);
  assert.match(hot, /hold heavy work/u);

  const cooled = cpuAlarmText('cooled', host(38, 0.9));
  assert.match(cooled, /CPU 38%/);
  assert.match(cooled, /clear to work/u);

  // No fabricated numbers when nothing but CPU was read (Windows).
  const win = cpuAlarmText('hot', { cpuPct: 95, load1: null, cores: 8 });
  assert.match(win, /CPU 95%/);
  assert.doesNotMatch(win, /load/);

  // Nothing measured at all → nothing said.
  assert.equal(cpuAlarmText('hot', {}), '⚠ CPU load — hold heavy work until it cools');
  assert.equal(cpuAlarmText('other', host(90, 5)), '');
});

test('the hook confirms over more than one sample and samples on its own clock', () => {
  assert.equal(CPU_ALARM.confirmSamples >= 2, true, 'a one-second spike must not be announced');
  assert.match(hookSrc, /setInterval\(evaluate/);
  assert.match(hookSrc, /cpuAlarmText\('hot'/);
  assert.match(hookSrc, /cpuAlarmText\('cooled'/);
  assert.match(hookSrc, /alarmCooldownMs/);
});

test('App.jsx wires the flag beside cpu/ram and the hook to the transcript', () => {
  assert.match(appSrc, /import useCpuAlarm from '\.\/hooks\/useCpuAlarm\.js';/);
  assert.match(appSrc, /import \{ cpuBadge, cpuLevel \} from '\.\/utils\/cpuAlarm\.js';/);
  assert.match(appSrc, /const cpuStateLevel = useCpuAlarm\(host, agent\.note\);/);
  assert.match(appSrc, /const cpuFlag = cpuBadge\(/);
  assert.match(appSrc, /\.\.\.cpuFlagParts,/);
  assert.match(appSrc, /\.\.\.cpuFlagTerse,/);
});
