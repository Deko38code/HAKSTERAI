/* A drag stays in the grids, and a released drag copies — measured on the real
 * layout, both with and without the clamp.
 *
 * Owner, 2026-12-16: "make when i hold shift it stays in lines and grids and
 * copy's whats hi lighted".
 *
 * A terminal's OWN shift+drag never reaches this app — the renderer holds the
 * mouse, so shift is the terminal's escape hatch and copies screen CELLS. What
 * IS ours is the plain drag: OpenTUI climbs one container up on every drag step
 * that leaves the current one, so a sweep past the card's right edge pulled the
 * live sidebar into the highlight, and nothing copied until Ctrl+C.
 *
 * This probe proves three things against the real MessageBlock + sidebar scene:
 *   1. the unclamped drag really does put sidebar renderables in the selection
 *      (the defect this fix is for, measured, not assumed);
 *   2. with the clamp the selection never leaves the transcript box, and what
 *      it holds is exactly the command;
 *   3. the wiring in ui/src/App.jsx is the wiring tested here — the clamp sits
 *      on updateSelection, the release handler copies through the same scoped
 *      text, a stray click is not a copy, and the notice says no shift is
 *      needed.
 *
 * Run: bun cli/ui/__smoke__/copy-drag-clamp-probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { createTestRenderer } from '@opentui/core/testing';
import { createRoot, flushSync } from '@opentui/react';
import MessageBlock from '../src/components/MessageBlock.jsx';
import { clampSelectionContainers, isWithin, selectionText, selectionTouches } from '../src/utils/selection.js';

const CMD = '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin';
const WIDTH = Number(process.env.PROBE_W || 72);
const CARD = 46;

const setup = await createTestRenderer({ width: WIDTH, height: 24 });
const { renderer, renderOnce, dispose } = setup;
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
      React.createElement('box', { style: { width: WIDTH - CARD, flexDirection: 'column' } },
        React.createElement('text', { fg: 'green' }, '│ ◈ LIVE'),
        React.createElement('text', { fg: 'gray' }, '│ idle · 0 calls'),
        React.createElement('text', { fg: 'green' }, '│ ▶ Output'))),
    React.createElement('text', { fg: 'cyan' }, '⟪composer⟫ enter send · alt+enter newline · ctrl+c copies'));
}
flushSync(() => root.render(React.createElement(Scene)));
await renderOnce();

const texts = [];
(function walk(node) {
  if (!node) return;
  if (typeof node.getSelectedText === 'function') texts.push(node);
  for (const child of node.getChildren?.() || node.children || []) walk(child);
})(renderer.root);

const label = texts.find((n) => String(n.plainText || '').startsWith('HAKSTER-AI'));
const hint = texts.find((n) => String(n.plainText || '').includes('⟪composer⟫'));
if (!label || !hint || !transcriptBox) {
  console.error('probe: could not find the label/prose/hint/transcript box');
  await dispose();
  process.exit(1);
}

// The operator's drag, in real mouse steps: down from the card's label, right
// across its prose, past the card's right edge into the live panel's rows and
// finally onto the composer hint row. The step-by-step motion matters — one
// jump does not leave the current container, and leaving it is exactly what
// makes OpenTUI climb a container and pull a panel in.
const DRAG_STEPS = 8;
const drag = () => {
  renderer.startSelection(label, label.x, label.y);
  const targetX = hint.x + hint.width;
  const targetY = hint.y;
  for (let i = 1; i <= DRAG_STEPS; i += 1) {
    const f = i / DRAG_STEPS;
    const x = Math.round(label.x + (targetX - label.x) * f);
    const y = Math.round(label.y + (targetY - label.y) * f);
    renderer.updateSelection(hint, x, y, { finishDragging: i === DRAG_STEPS });
  }
};

// ── 1. WITHOUT the clamp — the defect, measured. ────────────────────────────
drag();
await renderOnce();
const before = renderer.getSelection();
const beforeRaw = before?.getSelectedText?.() ?? '';
const beforeOwn = (before.selectedRenderables || []).filter((r) => isWithin(r, transcriptBox));
const beforeForeign = (before.selectedRenderables || []).filter((r) => !isWithin(r, transcriptBox));
const beforeTouchedForeign = (before.touchedRenderables || []).filter((r) => !isWithin(r, transcriptBox));
const beforeGarbage = /│|◈ LIVE|▶ Output|⟪composer⟫/.test(beforeRaw);

// ── 2. WITH the clamp, wired exactly as ui/src/App.jsx wires it. ────────────
renderer.clearSelection();
await renderOnce();
const original = renderer.updateSelection;
renderer.updateSelection = function clampedUpdateSelection(renderable, x, y, options) {
  const out = original.call(this, renderable, x, y, options);
  clampSelectionContainers(this, transcriptBox);
  return out;
};
drag();
await renderOnce();
const after = renderer.getSelection();
const afterOwn = (after.selectedRenderables || []).filter((r) => isWithin(r, transcriptBox));
const afterForeign = (after.selectedRenderables || []).filter((r) => !isWithin(r, transcriptBox));
const afterTouchedForeign = (after.touchedRenderables || []).filter((r) => !isWithin(r, transcriptBox));
const copied = selectionText(after, transcriptBox);
renderer.updateSelection = original;

// ── 3. The source carries this wiring, and a click is not a copy. ───────────
const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'App.jsx'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'package.json'), 'utf8'));

console.log('=== unclamped drag (the defect) ===');
console.log(`selected ${beforeOwn.length} transcript + ${beforeForeign.length} foreign · touched ${beforeTouchedForeign.length} foreign`);
console.log(JSON.stringify(beforeRaw));
console.log('=== clamped drag (what copies now) ===');
console.log(`selected ${afterOwn.length} transcript + ${afterForeign.length} foreign · touched ${afterTouchedForeign.length} foreign`);
console.log(JSON.stringify(copied));

const checks = [
  ['the unclamped drag really did reach outside the transcript', beforeForeign.length > 0 || beforeTouchedForeign.length > 0 || beforeGarbage],
  ['the clamped drag selects nothing outside the transcript', afterForeign.length === 0],
  ['the clamped drag highlights nothing outside the transcript', afterTouchedForeign.length === 0],
  ['the clamped drag still selects transcript text', afterOwn.length > 0],
  ['the copy is exactly the command', copied === CMD],
  ['selectionTouches sees the transcript', selectionTouches(after, transcriptBox) === true],
  ['selectionTouches stays false for a panel-only drag', selectionTouches(before, null) === false],
  ['clamp is a no-op when the transcript is not in the chain', clampSelectionContainers({ selectionContainers: [{}, {}], notifySelectablesOfSelectionChange() {} }, transcriptBox) === false],
  ['App clamps updateSelection against the transcript box', /r\.updateSelection = function clampedUpdateSelection/.test(src) && /clampSelectionContainers\(this, transcriptBoxRef\.current\)/.test(src)],
  ['App copies on release through the scoped text', /useSelectionHandler\(\(selection\) => \{/.test(src) && /selectionText\(selection, root\)/.test(src)],
  ['App refuses to copy a stray click', /rows < 2 && solid < 8/.test(src)],
  ['the notice tells the operator shift is not needed', /drag is enough, no shift/.test(src)],
  ['the copied text reports a reachable clipboard honestly', /no clipboard is reachable here/.test(src)],
  ['the CLI version is bumped past 0.3.158', Number(String(pkg.version).split('.').pop()) > 158],
];
console.log('\n=== checks ===');
let failed = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
  if (!pass) failed += 1;
}
await dispose();
process.exit(failed ? 1 : 0);
