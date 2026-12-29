/* Types a real sentence one character at a time and records, per keystroke,
 * where the caret is and how tall the composer grew.
 *
 * The owner's report (2026-12-29): "when i type sometime in cli it glitches the
 * cursor tweaks til i hit buttons or esc". This probe exists to make that
 * observable: a caret that stops advancing, jumps backwards, or a composer box
 * that oscillates between two heights while the draft only ever grows, is the
 * glitch. A clean run shows the caret advancing by one column per character and
 * the box height only ever stepping up.
 *
 * Usage: bun ui/__smoke__/cursor-jitter-probe.mjs [width] [height]
 */
import React from 'react';
process.env.HOME = '/tmp/probe-home';
process.env.HAKSTER_NO_INTRO = '1';
process.env.HAKSTER_NO_HISTORY = '1';

const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: App } = await import('/home/ghost/haksterAi/cli/ui/src/App.jsx');

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
globalThis.fetch = async () =>
  new Response(JSON.stringify({ phase: 'idle', connected: true, model: 'p', trust: 3, tokens: 0 }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const W = Number(process.argv[2] || 100);
const H = Number(process.argv[3] || 30);
const TEXT = 'restart the cinevault service and tell me why the stream keeps buffering on the firestick again please';

const setup = await createTestRenderer({ width: W, height: H });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(400);
await setup.flush();

/** Composer box: first row with the › prompt, expanded to its borders. */
function composerFrame() {
  const f = setup.captureCharFrame().split('\n');
  const gi = f.findIndex((l) => l.includes('›'));
  if (gi < 0) return { height: 0, rows: [], line: gi };
  let top = gi;
  while (top > 0 && !/^\s*[╭┌]/.test(f[top])) top -= 1;
  let bot = gi;
  while (bot < f.length - 1 && !/^\s*[╰└]/.test(f[bot])) bot += 1;
  const lines = f.slice(top, bot + 1);
  return { height: lines.length, rows: lines.slice(1, -2), line: gi, top };
}

const trace = [];
const typed = [];
for (const ch of TEXT) {
  setup.mockInput.pressKeys([ch]);
  await setup.flush();
  await settle(45);
  await setup.flush();
  typed.push(ch);
  const { cursor } = setup.captureSpans();
  const cf = composerFrame();
  const draft = typed.join('');
  trace.push({
    ch,
    n: draft.length,
    cursor: cursor.slice(),
    boxH: cf.height,
    promptLine: cf.line,
  });
}

/* Report only the keystrokes that look wrong, plus a summary. */
const anomalies = [];
let prevH = null;
for (let i = 0; i < trace.length; i += 1) {
  const t = trace[i];
  if (prevH !== null && t.boxH < prevH) {
    anomalies.push(`shrank: box ${prevH} -> ${t.boxH} at len ${t.n} (char '${t.ch}')`);
  }
  prevH = t.boxH;
}
/* Caret column must advance by one per character, modulo the wrap. */
const cols = new Set(trace.map((t) => t.cursor[0]));
const rows = new Set(trace.map((t) => t.cursor[1]));
let backwards = 0;
for (let i = 1; i < trace.length; i += 1) {
  const a = trace[i - 1].cursor;
  const b = trace[i].cursor;
  if (b[1] === a[1] && b[0] < a[0]) backwards += 1;
  if (b[1] < a[1]) backwards += 1;
}

console.log(`\n${W}x${H} · typed ${TEXT.length} chars`);
console.log(`  distinct caret columns: ${[...cols].join(',')}`);
console.log(`  distinct caret rows:    ${[...rows].join(',')}`);
console.log(`  box heights seen:       ${[...new Set(trace.map((t) => t.boxH))].join(',')}`);
console.log(`  backwards caret steps:  ${backwards}`);
console.log(`  anomalies: ${anomalies.length}`);
anomalies.slice(0, 12).forEach((a) => console.log(`   ! ${a}`));
/* Last 14 keystrokes, for eye-balling the caret walk at the wrap boundary. */
console.log('  tail trace (len, char, caret, box):');
trace.slice(-14).forEach((t) => console.log(`   ${String(t.n).padStart(3)} '${t.ch}' caret=${t.cursor.join(',')} box=${t.boxH}`));

/* The settled frame: if the draft is wrapped correctly here but the caret walk
 * above ran off the right edge, the wrap only catches up on a later re-render —
 * which is exactly the "cursor tweaks until I press something" report. */
await setup.flush();
const finalFrame = setup.captureCharFrame().split('\n');
let top = finalFrame.findIndex((l) => l.includes('›'));
while (top > 0 && !/^\s*[╭┌]/.test(finalFrame[top])) top -= 1;
let bot = top;
while (bot < finalFrame.length - 1 && !/^\s*[╰└]/.test(finalFrame[bot])) bot += 1;
console.log('  settled composer frame:');
for (let i = top; i <= bot; i += 1) console.log(`   ${i}: ${JSON.stringify(finalFrame[i])}`);
console.log(`  settled caret: ${setup.captureSpans().cursor.join(',')}`);
process.exit(0);
