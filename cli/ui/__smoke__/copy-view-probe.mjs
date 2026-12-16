/* What `/copy` and the Copy view actually hand over — measured on a real frame.
 *
 * Owner, 2026-12-16: "we need to fix my copy in cli to stay in output grids it
 * copies all other stuff garbage from side panels and middle panels catches all
 * bs". The paste that prompted it was transcript rows with the LiveSidebar's `│`
 * rails and the activity panel's `╭──╮` border welded onto the SAME cells — a
 * terminal-native drag copies screen cells, so no TUI-side filter can touch it.
 *
 * This probe pins both halves of the fix:
 *
 *   1. utils/copy-text.js turns the transcript into a STRING with no rail, no
 *      border, no label row, no composer hint, and the newest answer / newest
 *      command come out bare and complete;
 *   2. components/CopyScreen.jsx, rendered for real, paints ONLY that string —
 *      no box drawing and no panel text anywhere in the frame, so however far a
 *      native drag runs past the right edge there is nothing else to catch.
 *
 * Run: bun cli/ui/__smoke__/copy-view-probe.mjs
 */
import React from 'react';
import { createTestRenderer } from '@opentui/core/testing';
import { createRoot, flushSync } from '@opentui/react';
import CopyScreen from '../src/components/CopyScreen.jsx';
import {
  copyTextFromMessages,
  lastReplyText,
  lastCommandText,
} from '../src/utils/copy-text.js';

const CMD = '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin';
const ANSWER = 'Wrote META_PAGE_TOKEN into server/.env (mode 600) and never printed it.';
const OUTPUT = 'ok\n2 keys present\ntoken loaded from ~/.secrets.env';

const messages = [
  { role: 'user', text: 'add the meta page token to our env quietly' },
  {
    role: 'assistant',
    rounds: [
      {
        text: '',
        thinking: 'the operator wants the key stored, not echoed',
        tools: [{ name: 'exec_shell', args: { command: CMD }, result: OUTPUT, ms: 240 }],
      },
      { text: ANSWER, tools: [] },
    ],
  },
];

const all = copyTextFromMessages(messages);
const reply = lastReplyText(messages);
const command = lastCommandText(messages);
const cut = copyTextFromMessages(messages, { maxLines: 3 });

// --- the real frame -------------------------------------------------------
const W = 72;
const H = 24;
const setup = await createTestRenderer({ width: W, height: H });
const { renderer, renderOnce, captureCharFrame, dispose } = setup;
const root = createRoot(renderer);
flushSync(() => root.render(
  React.createElement(CopyScreen, { width: W, height: H, text: all, lines: all.split('\n').length }),
));
await renderOnce();
const frame = captureCharFrame();
const rowText = frame.split('\n').map((l) => l.replace(/\s+$/, ''));
const widest = rowText.reduce((m, l) => Math.max(m, l.length), 0);

console.log('=== frame ===');
console.log(rowText.slice(0, 12).join('\n'));
console.log(`\n=== widest row ${widest} / ${W} · lines ${rowText.length} ===`);
console.log('=== copy ===');
console.log(JSON.stringify(all));

// Box-drawing that a drag could weld on: verticals, corners, tees, crosses.
const DRAWN = /[│╭╮╰╯┬┴├┤┼━┃┏┓┗┛╔╗╚╝]/;
const chromeIn = (s) => {
  const hits = [];
  if (DRAWN.test(s)) hits.push('box drawing');
  if (/⚡ Activity/.test(s)) hits.push('activity panel');
  if (/◈ LIVE|▶ Output|idle · 0 calls/.test(s)) hits.push('sidebar');
  if (/⟪composer⟫|ctrl\+c copies/.test(s)) hits.push('composer hint');
  if (/\b58-60\/60\b/.test(s)) hits.push('panel counter');
  return hits;
};

const checks = [
  ['the answer is in the copy', all.includes(ANSWER)],
  ['the command is in the copy, whole', all.includes(CMD)],
  ['the tool output is in the copy', all.includes('2 keys present')],
  ['no box drawing in the copy', !DRAWN.test(all)],
  ['no panel / sidebar / hint text in the copy', chromeIn(all).length === 0],
  ['reasoning is left out of the copy', !all.includes('not echoed')],
  ['the newest answer copies bare', reply === ANSWER],
  ['the newest command copies bare and complete', command === CMD],
  // The stated number is the copy's own arithmetic, not a constant: whatever the
  // fixture's line count is, the cut has to name exactly what it left out.
  [
    'a cut states its real dropped count',
    cut.split('\n')[0] === `… ${all.split('\n').length - 3} earlier line(s) not shown`,
  ],
  ['the frame paints transcript text', rowText.some((l) => l.includes('META_PAGE_TOKEN'))],
  ['the frame carries no box drawing', !DRAWN.test(frame)],
  ['the frame carries no panel text', chromeIn(frame).length === 0],
  ['the frame fits the viewport', widest <= W],
  ['the header states it is the output grids only', rowText[0].includes('output grids only')],
];

console.log('\n=== checks ===');
let failed = 0;
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`);
  if (!pass) failed += 1;
  if (!pass) {
    const hits = chromeIn(frame);
    if (hits.length) console.log(`      frame carried: ${hits.join(', ')}`);
  }
}
await dispose();
process.exit(failed ? 1 : 0);
