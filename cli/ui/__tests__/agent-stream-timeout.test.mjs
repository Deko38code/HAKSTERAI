/* A turn is abandoned for SILENCE, not for duration — on both ends of the wire.
 *
 * Owner, 2026-12-01: "see why haksterai server dropping in cli while working".
 * Two independent limits were ending runs that were still producing output:
 * the server killed any run at 600 s of total duration, and the TUI aborted its
 * own fetch at a flat 300 s. Each one alone dropped a working session mid-turn.
 *
 * The server half is pinned by server/__smoke__/cli-killer-probe.mjs
 * (AGENT_IDLE_TIMEOUT_MS / AGENT_HARD_TIMEOUT_MS). This pins the client half:
 *   1. the silence window keeps its 300 s default through
 *      HAKSTER_AGENT_TIMEOUT_MS, and a 45 min hard ceiling sits above it;
 *   2. the silence clock is BUMPED for every chunk that arrives — a stream that
 *      keeps talking is never aborted by it;
 *   3. an abort that was not the operator's is reported as silence, so the
 *      transcript says why the run ended instead of a bare "timed out".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(here, '..', '..', '..', ...p), 'utf8');

const SRC = 'cli/ui/src/hooks/useAgentStream.js';
const src = read(SRC);

test('the silence window is 5 min, overridable, with a 45 min ceiling above it', () => {
  assert.match(
    src,
    /const DEFAULT_TIMEOUT_MS = Math\.max\(30000, Number\(process\.env\.HAKSTER_AGENT_TIMEOUT_MS\) \|\| 300000\);/,
    'the silence window is not a literal 300000 default behind HAKSTER_AGENT_TIMEOUT_MS',
  );
  assert.match(
    src,
    /const HARD_TIMEOUT_MS = Math\.max\(\s*DEFAULT_TIMEOUT_MS,\s*Number\(process\.env\.HAKSTER_AGENT_HARD_TIMEOUT_MS\) \|\| 2700000,?\s*\);/,
    'the 45 min hard ceiling is missing',
  );
});

test('the silence clock restarts on every chunk, and the hard clock never does', () => {
  const start = src.indexOf('const dispatchOnce = async');
  assert.ok(start > 0, 'dispatchOnce not found');
  const body = src.slice(start, src.indexOf('/* Run one attempt', start));

  // One resettable idle timer plus one fixed ceiling timer.
  assert.match(body, /let idleTimer = setTimeout\(\(\) => controller\.abort\(\), DEFAULT_TIMEOUT_MS\);/);
  assert.match(body, /const hardTimer = setTimeout\(\(\) => controller\.abort\(\), HARD_TIMEOUT_MS\);/);

  // bumpIdle must reset the idle timer, not merely exist.
  const bump = body.indexOf('const bumpIdle = () => {');
  assert.ok(bump > 0, 'bumpIdle is missing');
  assert.match(body.slice(bump, bump + 220), /idleTimer = setTimeout\(\(\) => controller\.abort\(\), DEFAULT_TIMEOUT_MS\)/);

  // …and it must be called for every chunk of stream that arrives.
  const readAt = body.indexOf('await reader.read()');
  assert.ok(readAt > 0, 'the reader loop is missing');
  assert.match(body.slice(readAt, readAt + 260), /bumpIdle\(\);/, 'a chunk arrives but the silence clock is not bumped');

  // Both clocks are cleared when the attempt ends, whichever way it ends.
  const fin = body.lastIndexOf('} finally {');
  assert.ok(fin > 0, 'finally block is missing');
  const finBody = body.slice(fin, fin + 160);
  assert.match(finBody, /clearTimeout\(idleTimer\);/);
  assert.match(finBody, /clearTimeout\(hardTimer\);/);

  // The old flat timer over the whole request is gone.
  assert.ok(
    !/const timeout = setTimeout\(\(\) => controller\.abort\(\), DEFAULT_TIMEOUT_MS\);/.test(body),
    'a single flat timer over the whole request is back — long runs would be cut again',
  );
});

test('a run abandoned for silence says so', () => {
  assert.match(
    src,
    /`no output from the server for \$\{Math\.round\(DEFAULT_TIMEOUT_MS \/ 60000\)\} min — run abandoned`/,
    'the abort message no longer names silence',
  );
});
