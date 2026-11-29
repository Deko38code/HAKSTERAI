/* message-store — the transcript's memory bounds (owner, 2026-11-29: "go fix
 * anomaly").
 *
 * Why this test exists: a TUI left open for hours held 990 MB RSS while drawing
 * the newest 40 turns. The store kept every turn forever, every tool result
 * verbatim, and every abandoned call spinning. These assertions pin the three
 * bounds and — just as important — the fact that a cut is always STATED, never
 * silent, and that a live turn's structure is preserved exactly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_MESSAGES,
  RESULT_MAX_CHARS,
  OLD_RESULT_KEEP,
  STALE_RESULT,
  clampResult,
  settleStaleCalls,
  compactMessage,
  trimMessages,
} from '../src/utils/message-store.js';

test('a result under the cap is untouched (no marker, same value)', () => {
  const s = 'line one\nline two\n';
  assert.equal(clampResult(s, 1000), s);
});

test('a result over the cap is cut to exactly the cap, head and tail kept, and says how much went', () => {
  const big = `${'H'.repeat(5000)}${'M'.repeat(5000)}${'T'.repeat(5000)}`;
  const out = clampResult(big, 1000);
  assert.equal(out.length, 1000, 'the stored value must never exceed the cap');
  assert.ok(out.startsWith('H'), 'head is kept');
  assert.ok(out.endsWith('T'), 'tail is kept — the newest output is what a card scrolls to');
  const m = out.match(/\[(\d+) chars trimmed from this output\]/);
  assert.ok(m, 'the cut is stated');
  assert.equal(Number(m[1]), big.length - 1000, 'the marker names the real difference');
});

test('clamping is idempotent — a second pass changes nothing', () => {
  const big = 'x'.repeat(9000);
  const once = clampResult(big, 500);
  assert.equal(clampResult(once, 500), once);
});

test('the marker fits inside the budget so the cap is a hard bound', () => {
  for (const keep of [60, 120, 1000]) {
    const out = clampResult('q'.repeat(100000), keep);
    assert.equal(out.length, keep);
  }
});

test('a call whose run ended is settled as a stated ERROR, not a success', () => {
  const msg = {
    id: 'a1',
    role: 'assistant',
    tools: [{ id: 't1', name: 'run_shell', result: null }],
    rounds: [{ text: '', thinking: '', tools: [{ id: 't1', name: 'run_shell', result: null }] }],
  };
  const next = settleStaleCalls(msg);
  assert.equal(next.tools[0].result, STALE_RESULT);
  assert.match(STALE_RESULT, /^Error:/, 'the card draws an Error: result red — an abandoned call is not a tick');
  assert.equal(next.rounds[0].tools[0].result, STALE_RESULT, 'the round the transcript draws carries it too');
  assert.equal(msg.tools[0].result, null, 'the input is not mutated in place');
});

test('a call that returned null is NOT re-settled once it has a real result', () => {
  const msg = { id: 'a2', tools: [{ id: 't2', result: 'ok\n1 file' }], rounds: [] };
  assert.equal(settleStaleCalls(msg), msg, 'same object back — nothing to change, no allocation');
});

test('compaction trims older results to the drawable size and leaves everything else identical', () => {
  const big = 'Z'.repeat(200000);
  const msg = {
    id: 'a3',
    role: 'assistant',
    text: 'the answer',
    tools: [{ id: 't3', name: 'read_file', result: big, ms: 12 }],
    rounds: [{ text: 'the answer', thinking: 'why', tools: [{ id: 't3', name: 'read_file', result: big, ms: 12 }] }],
  };
  const next = compactMessage(msg, OLD_RESULT_KEEP);
  assert.equal(next.tools[0].result.length, OLD_RESULT_KEEP);
  assert.equal(next.rounds[0].tools[0].result.length, OLD_RESULT_KEEP);
  assert.equal(next.rounds[0].tools[0].ms, 12, 'measured duration survives compaction');
  assert.equal(next.rounds[0].thinking, 'why', 'reasoning survives compaction');
  assert.equal(next.text, 'the answer');
  assert.equal(msg.tools[0].result.length, 200000, 'the input is not mutated in place');
});

test('compaction of an already-small turn returns the same object (no per-turn churn)', () => {
  const msg = { id: 'a4', tools: [{ id: 't4', result: 'small', ms: 3 }], rounds: [] };
  assert.equal(compactMessage(msg, OLD_RESULT_KEEP), msg);
});

test('the store keeps the newest MAX_MESSAGES turns and drops only the oldest', () => {
  const list = Array.from({ length: MAX_MESSAGES + 25 }, (_, i) => ({ id: `m${i}` }));
  const kept = trimMessages(list, MAX_MESSAGES);
  assert.equal(kept.length, MAX_MESSAGES);
  assert.equal(kept[0].id, 'm25', 'the oldest 25 went');
  assert.equal(kept[kept.length - 1].id, `m${MAX_MESSAGES + 24}`, 'the newest is still the tail');
});

test('a list already inside the cap is returned as-is (a short session allocates nothing)', () => {
  const list = [{ id: 'a' }, { id: 'b' }];
  assert.equal(trimMessages(list, MAX_MESSAGES), list);
});

test('the caps are sane relative to what the UI draws', () => {
  // Transcript mounts 40 turns; the store keeps a deep scrollback above that.
  assert.ok(MAX_MESSAGES >= 40 * 2, 'store is a scrollback, not the window');
  assert.ok(OLD_RESULT_KEEP < RESULT_MAX_CHARS, 'older results are compacted below the live cap');
  // A 300-column card still fits comfortably; the card draws 3 lines.
  assert.ok(OLD_RESULT_KEEP >= 8000, 'compaction must not cut a value a wide card can still read');
});

test('a bounded session cannot retain unbounded bytes', () => {
  // Worst case the store can hold after compaction: every turn, every round,
  // a few calls each, each result at OLD_RESULT_KEEP. Assert the ceiling is
  // small enough to be irrelevant next to the 990 MB a live one had reached.
  const turns = MAX_MESSAGES;
  const callsPerTurn = 6;
  const ceiling = turns * callsPerTurn * OLD_RESULT_KEEP * 2; // flat tools + rounds
  assert.ok(ceiling < 64 * 1024 * 1024, `retained results ceiling ${(ceiling / 1048576).toFixed(1)} MB must stay under 64 MB`);
});
