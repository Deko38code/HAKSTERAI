#!/usr/bin/env node
/* Steer-at-exit probe — a run must never close with a steer still in its inbox.
 *
 * The turn loop drained the steer inbox before each model call and again at the
 * run-end checkpoint, but the EARLY exits (exact-repeat break, semantic-repeat
 * break, duplicate tool call, diagnosis timeout, phantom-loop break) still
 * closed the run on the spot. A steer waiting at any of them came back to the
 * client as `steer_undelivered` and only ran on the operator's NEXT turn — the
 * "they are getting to you late … shouldn't still be in steer after your done"
 * case (owner, 2026-12-16). Each exit now takes one more turn for it, bounded,
 * and the dangling-tool_call guard keeps that next request valid.
 *
 * Run: node server/__smoke__/steer-exit-probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.resolve(here, '../src/index.js'), 'utf8');

let pass = 0;
const ok = (m) => { pass++; console.log(`✓ ${m}`); };
const fail = (m) => { console.error(`✗ ${m}`); process.exit(1); };

// ── 1. the real helper, executed ────────────────────────────────────────────
const S = src.indexOf('  // ── Live steering rescue');
const E = src.indexOf('  // ── end live steering rescue ──');
if (S === -1) fail('the steer rescue helper is missing from server/src/index.js');
if (E === -1) fail('the helper has no end marker for the probe to slice');
if (E < S) fail('the helper markers are out of order');
const block = src.slice(S, E);

const makeRescue = () => new Function(
  'runId', 'agentSteerRuns', 'agentMessages', 'res',
  `${block}\n return { rescueSteer, getRescues: () => steerRescues, max: STEER_RESCUE_MAX };`,
);

const run = (inboxItems, lastMsg) => {
  const writes = [];
  const agentMessages = lastMsg ? [lastMsg] : [{ role: 'assistant', content: 'first answer' }];
  const agentSteerRuns = new Map([['run-1', { items: [...inboxItems], at: 0 }]]);
  const res = { write: (s) => writes.push(s) };
  const api = makeRescue()('run-1', agentSteerRuns, agentMessages, res);
  return { api, agentMessages, agentSteerRuns, writes, res };
};

// Case 1 — a waiting steer keeps the run alive and reaches the model
{
  const { api, agentMessages, agentSteerRuns, writes } = run(['no — use the other file']);
  const took = api.rescueSteer('the duplicate-tool-call loop break');
  if (took !== true) fail('Case 1: rescueSteer returned false with a steer waiting');
  if (agentSteerRuns.get('run-1').items.length !== 0) fail('Case 1: inbox was not drained');
  const sys = agentMessages.find((m) => m.role === 'system' && /LIVE USER STEERING/.test(m.content || ''));
  if (!sys) fail('Case 1: no steering system message was added');
  if (!/no — use the other file/.test(sys.content)) fail('Case 1: system message lost the steer text');
  if (!/duplicate-tool-call/.test(sys.content)) fail('Case 1: system message does not name the boundary');
  const evt = writes.map((w) => { try { return JSON.parse(String(w).replace(/^data: /, '').trim()); } catch { return null; } })
    .find((e) => e && e.type === 'steer');
  if (!evt) fail('Case 1: no `steer` event was emitted');
  if (!/no — use the other file/.test(evt.content)) fail('Case 1: steer event lost the text');
  ok('a waiting steer is taken at the exit, not handed back');
}

// Case 2 — bounded: a break that stopped a loop cannot become an endless run
{
  // One steer per call: the drain batches up to 8, so the bound can only be
  // read by arriving one at a time.
  const { api, agentSteerRuns } = run([]);
  const inbox = agentSteerRuns.get('run-1');
  const calls = [];
  for (let i = 0; i < 3; i++) {
    inbox.items.push(`steer-${i}`);
    calls.push(api.rescueSteer(`r${i}`));
  }
  if (calls[0] !== true || calls[1] !== true) fail(`Case 2: expected 2 rescues, got ${JSON.stringify(calls)}`);
  if (calls[2] !== false) fail('Case 2: a third rescue was allowed — the bound is gone');
  if (api.getRescues() !== api.max) fail('Case 2: rescues counted more than the cap');
  if (inbox.items.length !== 1) fail('Case 2: the capped steer must stay for the client');
  ok('rescue is bounded — a third waiting steer is handed back, never re-looped');
}

// Case 3 — empty inbox: the exit behaves exactly as before
{
  const { api, agentMessages, writes } = run([]);
  const before = agentMessages.length;
  if (api.rescueSteer('anything') !== false) fail('Case 3: rescue fired with an empty inbox');
  if (writes.length !== 0) fail('Case 3: an empty inbox produced an event');
  if (agentMessages.length !== before) fail('Case 3: an empty inbox changed the conversation');
  ok('empty inbox: the exit is untouched');
}

// Case 4 — a run without a runId cannot rescue
{
  const agentMessages = [];
  const api = makeRescue()(null, new Map(), agentMessages, { write: () => {} });
  if (api.rescueSteer('x') !== false) fail('Case 4: a run with no runId rescued a steer');
  ok('runs without a runId are untouched');
}

// Case 5 — a dangling tool_call is dropped so the next request stays valid
{
  const dangling = { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'exec_shell', arguments: '{}' } }] };
  const { api, agentMessages } = run(['go left'], dangling);
  api.rescueSteer('the duplicate-tool-call loop break');
  if (agentMessages.some((m) => Array.isArray(m.tool_calls))) fail('Case 5: an unanswered tool_call survived the rescue — the next request would be invalid');
  const sys = agentMessages.find((m) => m.role === 'system');
  if (!sys) fail('Case 5: the steer message was lost with the dangling call');
  ok('an unanswered tool_call is dropped before the steer turn');

  const withProse = { role: 'assistant', content: 'let me check', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] };
  const r2 = run(['go right'], withProse);
  r2.api.rescueSteer('r');
  const kept = r2.agentMessages.find((m) => m.role === 'assistant');
  if (!kept || kept.content !== 'let me check') fail('Case 5: an assistant message with prose was dropped');
  if (Array.isArray(kept.tool_calls)) fail('Case 5: tool_calls were kept on an assistant message with prose');
  ok('prose is kept, only the unanswered calls are dropped');
}

// ── 2. every early exit carries the rescue ──────────────────────────────────
const loopAt = src.indexOf('turnLoop: for (let turn = 0; turn < maxTurns; turn++) {');
if (loopAt === -1) fail('the turn loop lost its `turnLoop:` label — a nested exit cannot continue the run');
ok('the turn loop is labelled');

const loopEnd = src.indexOf('\n    // Hit max turns', loopAt);
if (loopEnd === -1) fail('could not find the end of the turn loop');
const loop = src.slice(loopAt, loopEnd);

const exits = [
  ['exact-repeat', "reason: 'exact_repeat'"],
  ['semantic-repeat', "reason: 'semantic_repeat'"],
  ['duplicate-tool-call', 'if (dupes >= DUPE_CALL_LIMIT) {'],
  ['diagnosis-timeout', 'if (readOnlyWarnings >= READ_ONLY_HARD_STOP) {'],
  ['phantom-loop', 'const breakCount = loopDetect.loopBreaks[phantomNudge.reason];'],
];
for (const [name, marker] of exits) {
  const at = loop.indexOf(marker);
  if (at === -1) fail(`${name}: its exit marker is missing`);
  const window = loop.slice(at, at + 1600);
  const rescueAt = window.indexOf('if (rescueSteer(');
  const clearAt = window.indexOf('clearInterval(heartbeat);');
  if (rescueAt === -1) fail(`${name}: the exit has no steer rescue — a waiting steer would be handed back`);
  if (clearAt === -1) fail(`${name}: could not find its heartbeat clear`);
  if (rescueAt > clearAt) fail(`${name}: the rescue runs AFTER the run is torn down`);
  if (!/continue turnLoop;/.test(window.slice(rescueAt, rescueAt + 120))) fail(`${name}: the rescue does not continue the run`);
  ok(`${name}: a waiting steer keeps the run open`);
}

// ── 3. the abort path must NOT rescue (the operator is stopping it) ─────────
const abortAt = loop.indexOf('if (aborted) {');
if (abortAt === -1) fail('the abort guard is missing from the loop');
const abortWindow = loop.slice(abortAt, abortAt + 400);
if (/rescueSteer/.test(abortWindow)) fail('the abort path rescues a steer — an operator stop must stop');
ok('abort still stops the run; no rescue on a stop');

// ── 4. the last resort is still there for a steer a capped run cannot take ──
if (!/steer_undelivered/.test(src)) fail('`steer_undelivered` is gone — a capped-out steer would be dropped');
if (!/agentSteerRuns\.get\(runId\)/.test(src)) fail('the run-end drain was removed');
ok('undelivered steers are still handed back, never dropped');

console.log(`\n${pass}/${pass} steer-exit checks pass`);
