/* Render pin for the CPU load alarm on the header row (§38-adjacent).
 *
 * Owner, 2026-11-30: "and when u work add cpu warning alarm to know when to fix
 * high loads cpu etc or when to work light".
 *
 * The unit test pins the thresholds; this pins the SURFACE — that the flag
 * actually lands on the top row, beside the cpu/ram readings, in each state,
 * and that it degrades to the terse form instead of vanishing on a narrow
 * terminal. The host reading is faked deterministically (a /proc/stat whose
 * counters advance in a chosen ratio, and a chosen load average) so the
 * assertion does not depend on how busy this box happens to be.
 *
 * Run with Bun, like the other ui/__smoke__ probes:
 *   bun ui/__smoke__/cpualarm-probe.mjs
 */
import React from 'react';
import fs from 'node:fs';
import os from 'node:os';

process.env.HAKSTER_NO_INTRO = '1';
process.env.HAKSTER_NO_HISTORY = '1';

// ── Deterministic host reading ────────────────────────────────────────────
// useHostStats reads /proc/stat through fs.readFileSync and os.loadavg() for
// the load average. Both are patched BEFORE App is imported so every sample
// sees the chosen state; everything else falls through to the real functions.
const REAL_READ = fs.readFileSync;
const REAL_LOADAVG = os.loadavg;
const state = { busyShare: 0.95, load1: 5.2 };
let statCalls = 0;

fs.readFileSync = function patchedRead(p, ...rest) {
  if (String(p) === '/proc/stat') {
    statCalls += 1;
    // One second of time per call, split between work and idle by busyShare.
    const total = 1000 * statCalls;
    const idle = Math.round(total * (1 - state.busyShare));
    // /proc/stat columns: user nice system idle iowait irq softirq steal …
    // idle must land in the 4th field or cpuTimes() reads it as 0 % idle.
    return `cpu  ${total - idle} 0 0 ${idle} 0 0 0 0 0 0\n`;
  }
  return REAL_READ.call(fs, p, ...rest);
};
os.loadavg = () => [state.load1, state.load1 * 0.9, state.load1 * 0.8];

const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: App } = await import('../src/App.jsx');

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

globalThis.fetch = async (url) => {
  const u = String(url);
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (u.includes('/api/tui/status')) return json({ phase: 'ACT', connected: true, model: 'glm-5.2:cloud', trust: 3, tokens: 41000, user: { username: 'ghost' } });
  if (u.includes('/api/agent/mcp-status')) return json({ servers: [] });
  if (u.includes('/api/agent/mcp-output')) return json({ output: [] });
  return json({});
};

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

async function frame(cols, rows) {
  const setup = await createTestRenderer({ width: cols, height: rows });
  const root = createRoot(setup.renderer);
  flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
  await setup.flush();
  await settle(1100); // warm sample + at least one alarm tick
  const lines = setup.captureCharFrame().split('\n').map(strip);
  root.unmount();
  setup.renderer.destroy();
  return lines;
}

const STATES = [
  // [label, busyShare, load1, expected flag, forbidden flags]
  ['hot', 0.95, 5.2, 'CPU HOT', ['✓ light', '◔ busy']],
  ['busy', 0.68, 1.2, '◔ busy', ['CPU HOT', '✓ light']],
  ['light', 0.05, 0.2, '✓ light', ['CPU HOT', '◔ busy']],
];

for (const [label, busyShare, load1, expected, wrong] of STATES) {
  state.busyShare = busyShare;
  state.load1 = load1;
  statCalls = 0;
  const lines = await frame(130, 40);
  const top = lines[0] || '';
  console.log(`\n[${label} 130x40] top: ${top.trimEnd()}`);
  check(`${label}: flag on the top row`, top.includes(expected), `top="${top.trimEnd()}"`);
  check(`${label}: sits beside the cpu/ram readings`, /cpu\s/.test(top) && top.indexOf(expected) > top.indexOf('cpu'));
  for (const w of wrong) check(`${label}: does not also show "${w}"`, !top.includes(w));
}

// Narrow: the terse form keeps the hot flag (it is the one worth the cells).
state.busyShare = 0.95;
state.load1 = 5.2;
statCalls = 0;
const narrow = await frame(64, 30);
const nTop = narrow[0] || '';
console.log(`\n[hot 64x30] top: ${nTop.trimEnd()}`);
check('hot 64x30: still flagged on a narrow terminal', nTop.includes('CPU HOT'), `top="${nTop.trimEnd()}"`);

// ── The alarm itself ──────────────────────────────────────────────────────
// The badge is the at-a-glance state; the alarm is the one measured sentence
// the transcript gets when the box crosses into hot. Start light, run hot
// mid-frame, and assert the sentence lands — exactly once, so it cannot become
// a per-tick message. Then cool it back down and assert the all-clear.
async function alarmRun() {
  state.busyShare = 0.05;
  state.load1 = 0.2;
  statCalls = 0;
  const setup = await createTestRenderer({ width: 130, height: 40 });
  const root = createRoot(setup.renderer);
  flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
  await setup.flush();
  await settle(900);                       // light, confirmed
  state.busyShare = 0.97;                  // now hot, and stays hot
  state.load1 = 6.1;
  await settle(3500);                      // two confirm ticks + render
  const hotLines = setup.captureCharFrame().split('\n').map(strip);
  state.busyShare = 0.04;                  // cool back down
  state.load1 = 0.1;
  await settle(3500);
  const coolLines = setup.captureCharFrame().split('\n').map(strip);
  root.unmount();
  setup.renderer.destroy();
  return { hotLines, coolLines };
}

const { hotLines, coolLines } = await alarmRun();
const hotText = hotLines.join('\n');
const coolText = coolLines.join('\n');
const hotCount = (hotText.match(/hold heavy work until it cools/g) || []).length;
const coolCount = (coolText.match(/cooled, light, clear to work/g) || []).length;
console.log('\n[alarm] hot transcript carries the sentence:', hotCount, 'time(s)');
console.log('[alarm] cooled transcript carries the all-clear:', coolCount, 'time(s)');
check('alarm: a hot crossing writes one measured sentence', hotCount === 1, `count=${hotCount}`);
check('alarm: that sentence names the real load', /load 6\.10 on 4 cores/.test(hotText), 'load not found');
check('alarm: cooling writes one all-clear', coolCount === 1, `count=${coolCount}`);
check('alarm: no duplicate alarms while it stays hot', hotCount < 2, `count=${hotCount}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
