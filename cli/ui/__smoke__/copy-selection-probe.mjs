/* What the transcript's copy actually hands over — measured on the real card.
 *
 * Owner, 2026-12-06: "fix the copy fuction in this cli picks up garbage when
 * copying commands to store keys". The TUI holds the mouse for its drag
 * selection, so Ctrl+C hands `renderer.getSelection().getSelectedText()` to the
 * clipboard. This renders the REAL MessageBlock (border, label, prose) beside a
 * live-sidebar stand-in and over a composer hint row — the exact neighbours the
 * transcript has on a wide terminal — drags the way an operator does when the
 * command wraps, and prints both what the old path would have copied and what
 * utils/selection.js hands over now.
 *
 * Run: bun cli/ui/__smoke__/copy-selection-probe.mjs
 */
import React from 'react';
import { createTestRenderer } from '@opentui/core/testing';
import { createRoot, flushSync } from '@opentui/react';
import MessageBlock from '../src/components/MessageBlock.jsx';
import { selectionText, cleanSelectionText } from '../src/utils/selection.js';

const CMD = '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin';
const WIDTH = Number(process.env.PROBE_W || 72);
const CARD = 46; // transcript column; the sidebar takes the rest, sharing the card's rows

const setup = await createTestRenderer({ width: WIDTH, height: 24 });
const { renderer, renderOnce, captureCharFrame, dispose } = setup;
const root = createRoot(renderer);

let transcriptBox = null;
function Scene() {
  return React.createElement('box', { style: { flexDirection: 'column', width: WIDTH } },
    React.createElement('box', { style: { flexDirection: 'row', width: WIDTH } },
      React.createElement('box', {
        ref: (r) => { if (r) transcriptBox = r; },
        style: { width: CARD, flexDirection: 'column' },
      },
        React.createElement(MessageBlock, { message: { role: 'assistant', text: CMD, ms: 2100 }, width: CARD - 2 })),
      // The right-hand live panel: rails and labels, the shape the real one draws.
      React.createElement('box', { style: { width: WIDTH - CARD, flexDirection: 'column' } },
        React.createElement('text', { fg: 'green' }, '│ ◈ LIVE'),
        React.createElement('text', { fg: 'gray' }, '│ idle · 0 calls'),
        React.createElement('text', { fg: 'green' }, '│ ▶ Output'))),
    // The composer hint row, directly under the transcript in the real layout.
    React.createElement('text', { fg: 'cyan' }, '⟪composer⟫ enter send · alt+enter newline · ctrl+c copies'));
}
flushSync(() => root.render(React.createElement(Scene)));
await renderOnce();

console.log('=== frame ===');
console.log(captureCharFrame().split('\n').slice(0, 10).map((l) => l.replace(/\s+$/, '')).join('\n'));

const texts = [];
(function walk(node) {
  if (!node) return;
  if (typeof node.getSelectedText === 'function') texts.push(node);
  for (const child of node.getChildren?.() || node.children || []) walk(child);
})(renderer.root);

const label = texts.find((n) => String(n.plainText || '').startsWith('HAKSTER-AI'));
const prose = texts.find((n) => String(n.plainText || '').includes('secret-add'));
const rail = texts.find((n) => String(n.plainText || '').includes('◈ LIVE'));
const rail2 = texts.find((n) => String(n.plainText || '').includes('▶ Output'));
const hint = texts.find((n) => String(n.plainText || '').includes('⟪composer⟫'));
if (!label || !prose || !rail || !transcriptBox) {
  console.error('probe: could not find label/prose/rail/transcript box');
  await dispose();
  process.exit(1);
}
console.log('\n=== geometry === label', label.x, label.y, '· prose', prose.x, prose.y, '· rail', rail.x, rail.y);

// An operator drag: start on the card (its label row) and sweep right, past the
// card's edge, into the live panel's rows — the move that used to pick up rails.
renderer.startSelection(label, label.x, label.y);
renderer.updateSelection(hint, hint.x + hint.width, hint.y, { finishDragging: true });
await renderOnce();

const selection = renderer.getSelection();
const raw = selection?.getSelectedText?.() ?? '';
const now = selectionText(selection, transcriptBox);

console.log('\n=== old path (getSelectedText, what used to be copied) ===');
console.log(JSON.stringify(raw));
console.log('=== now (scoped to the transcript + cleaned) ===');
console.log(JSON.stringify(now));

const checks = [
  ['old path really did pick up garbage', /│|◈ LIVE|HAKSTER-AI|⟪composer⟫/.test(raw)],
  ['the command survives intact', now.includes(CMD)],
  ['no rail glyph in the copy', !now.includes('│')],
  ['no sidebar text in the copy', !/◈ LIVE|idle · 0 calls/.test(now)],
  ['no card label in the copy', !/HAKSTER-AI/.test(now)],
  ['no composer hint in the copy', !/⟪composer⟫/.test(now)],
  ['the copy is exactly the command', now === CMD],
  ['a prose-only selection still copies exactly', cleanSelectionText(CMD) === CMD],
];
console.log('\n=== checks ===');
let failed = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
  if (!pass) failed += 1;
}
await dispose();
process.exit(failed ? 1 : 0);
