/**
 * cli-attach-guard-probe — pins the "hold the apply on a live turn, not on an
 * attached CLI" rule.
 *
 * History, because the rule was reversed on purpose:
 *  - 2026-11-24 (owner: "no restart"): any CLI attached held the apply. The TUI
 *    polls /api/tui/status every 3 s, so one terminal left open overnight meant
 *    server code only ever applied at the next start.
 *  - 2026-12-27 (owner: "fix our server not update while any cli is active, only
 *    on start up"): the hold moved to the WORK. A turn in flight (TURN_PATHS:
 *    /api/agent/run and the other agent streams) still holds it, counted from
 *    its first byte because a turn that already printed output cannot be
 *    replayed. An attached but idle CLI no longer holds anything.
 *
 * Runs the REAL server/src/serverBuild.js in a child process with a shifted
 * Date.now, so uptime/quiet/turn windows can be crossed without waiting.
 *
 *  1. no CLI seen, box past boot + quiet  -> isIdle() true (apply allowed)
 *  2. CLI polled just now                 -> still idle (presence is not work)
 *  3. /api/agent/run opens               -> isIdle() false IMMEDIATELY
 *  4. hold reason names the turn, status carries turnsActive
 *  5. turn closes, quiet window not yet passed -> still held ('quiet window')
 *  6. turn closes + quiet window passed  -> idle again (apply resumes)
 *  7. a non-turn slow request still classifies as live work (LONG_REQUEST_MS)
 *  8. the explicit owner route is NOT gated (applyNow untouched)
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOD = path.join(HERE, '..', 'src', 'serverBuild.js');

const body = `
const assert = require('node:assert');
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;

const sb = require(${JSON.stringify(MOD)});

// A request the way express hands it to the tracker.
const opened = [];
function openReq(p, { end = null } = {}) {
  const listeners = {};
  const res = {
    writableEnded: false,
    on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
  };
  let closed = false;
  sb.track()({ path: p, socket: {} }, res, () => {});
  const close = () => {
    if (closed) return;
    closed = true;
    res.writableEnded = true;
    for (const fn of listeners.close || []) fn();
    for (const fn of listeners.finish || []) fn();
  };
  if (end != null) setTimeout(close, end);
  const entry = { close };
  opened.push(entry);
  return entry;
}

(async () => {
// 1. past the 90 s boot gate and the 60 s quiet window, no CLI
shift += 200000;
assert.strictEqual(sb.cliAttached(), false, '1: no CLI seen yet');
assert.strictEqual(sb.isIdle(), true, '1: idle, apply allowed');

// 2. CLI polls /api/tui/status now — attach is still reported, but not a hold
sb.noteCliSeen();
assert.strictEqual(sb.cliAttached(), true, '2: CLI attached');
assert.strictEqual(sb.isIdle(), true, '2: an attached CLI does not hold the apply');
assert.notStrictEqual(sb.status().holdReason, 'CLI session attached', '2: no CLI hold reason');

// 3. a real turn opens — held from the FIRST byte, no LONG_REQUEST_MS wait
const turn = openReq('/api/agent/run');
assert.strictEqual(sb.status().turnsActive, 1, '3: turn counted');
assert.strictEqual(sb.isIdle(), false, '3: held while a turn is in flight');
assert.strictEqual(sb.status().holdReason, 'agent turn in progress', '4: reason names the turn');

// 5. the turn closes; the quiet window has not passed yet
turn.close();
assert.strictEqual(sb.status().turnsActive, 0, '5: turn released');
assert.strictEqual(sb.isIdle(), false, '5: held through the quiet window');
assert.strictEqual(sb.status().holdReason, 'quiet window', '5: reason is the quiet window');

// 6. quiet window passes with the CLI still attached -> the apply resumes
shift += sb._constants.QUIET_MS + 1000;
sb.noteCliSeen();
assert.strictEqual(sb.cliAttached(), true, '6: CLI still attached');
assert.strictEqual(sb.isIdle(), true, '6: idle again with a CLI attached');

// 7. a non-turn request that stays open is still live work
const slow = openReq('/api/some-read');
await new Promise((r) => setTimeout(r, sb._constants.LONG_REQUEST_MS + 150));
assert.strictEqual(sb.status().longLived, 1, '7: slow request classified as live work');
assert.strictEqual(sb.isIdle(), false, '7: held while it is open');
slow.close();
assert.strictEqual(sb.status().longLived, 0, '7: released');

// 8. the idle gate lives in the tick (isIdle); the owner route forces through,
//    and the auto-apply re-checks the exit window before it leaves.
assert.strictEqual(typeof sb.applyNow, 'function', '8: applyNow still exported');
const src = require('node:fs').readFileSync(${JSON.stringify(MOD)}, 'utf8');
const fnSrc = src.slice(src.indexOf('function applyNow'), src.indexOf('function tick'));
assert.ok(/opts\\.force/.test(fnSrc), '8: exit window honours force (owner route)');
assert.ok(/turnsActive > 0/.test(fnSrc), '8: exit window re-checks live work');

console.log('ok 8/8');
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
`;

const out = execFileSync(process.execPath, ['-e', body], { encoding: 'utf8' });
process.stdout.write(out);
