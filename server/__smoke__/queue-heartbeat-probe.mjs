#!/usr/bin/env node
// ── queue-heartbeat-probe ────────────────────────────────────────────────
// Second half of the 2026-12-05 CLI-timeout diagnosis. The run gate is pinned
// to one concurrent turn while the box is constrained, so a second turn waits.
// That wait was silent: the client's own idle timer (DEFAULT_TIMEOUT_MS,
// 5 min) is the same length as the gate's maxWaitMs, so a queued turn read as
// "no output from the server for 5 min — run abandoned".
//
// This probe pins that the queue now speaks:
//   1. a queued acquire calls onQueued (the event the client renders),
//   2. the gate really does hold a second turn while it is constrained,
//   3. server/src/index.js starts the heartbeat on onQueued and stops it on
//      grant, on refusal and on release,
//   4. a granted slot is only reachable once the first turn releases.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createRunGate } = require('../src/agent/run-gate');

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

console.log('queue-heartbeat-probe');

(async () => {
  // 1 + 2: a constrained box holds the second turn and says so.
  const gate = createRunGate({
    maxConcurrent: 1,
    maxWaitMs: 10000,
    // deterministic pressure: same reading the live box reported
    sampler: () => ({ mode: 'constrained', loadPerCore: 6.68, availMb: 3125, swapUsedMb: 4546 }),
  });
  const events = [];
  const first = await gate.acquire({ userId: 'u1' });
  check('first turn is granted', typeof first === 'function');
  check('gate reports one slot in force',
    gate.state().effectiveMaxConcurrent === 1, JSON.stringify(gate.state()));

  let secondGranted = false;
  const secondPromise = gate.acquire({
    userId: 'u1',
    onQueued: (info) => events.push(info),
  }).then((fn) => { secondGranted = true; return fn; });

  await new Promise((r) => setTimeout(r, 250));
  check('a second turn is queued, not granted', secondGranted === false);
  check('the queue reports itself to the caller', events.length >= 1,
    `events=${JSON.stringify(events)}`);
  check('the queue event carries the numbers the client renders',
    events.length > 0 && events[0].active === 1 && events[0].maxConcurrent === 1,
    JSON.stringify(events[0] || null));

  // 4: granting only happens after release.
  first();
  await new Promise((r) => setTimeout(r, 250));
  check('the queued turn is granted once the slot frees', secondGranted === true);

  // 3: the source wiring.
  const { readFileSync } = require('node:fs');
  const path = require('node:path');
  const __dirname = path.dirname(new URL(import.meta.url).pathname);
  const src = readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');
  check('the heartbeat starts when the gate says the turn is queued',
    /onQueued: \([\s\S]{0,400}?startQueueBeat\(\);/.test(src));
  check('the heartbeat stops on grant',
    /stopQueueBeat\(\);\s*\n\s*\/\/ The client left while queued/.test(src));
  check('the heartbeat stops on refusal', /catch \(gateErr\) \{\s*\n\s*stopQueueBeat\(\);/.test(src));
  check('the heartbeat stops on release', /stopQueueBeat\(\);\s*\n\s*try \{ releaseFn\(\); \}/.test(src));
  check('a queued turn renders as QUEUED, not silence',
    /type: 'phase', phase: `QUEUED · \$\{st\.active\}/.test(src));
  check('the heartbeat interval is unref\'d so it never holds the event loop',
    /if \(queueBeat\.unref\) queueBeat\.unref\(\);/.test(src));

  console.log(`\n${pass}/${pass + fail} checks passed`);
  process.exit(fail === 0 ? 0 : 1);
})();
