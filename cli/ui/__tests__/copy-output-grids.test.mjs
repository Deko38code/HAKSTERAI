/* Copy stays inside the output grids — the wiring, pinned.
 *
 * Owner, 2026-12-16: "we need to fix my copy in cli to stay in output grids it
 * copies all other stuff garbage from side panels and middle panels catches all
 * bs". The pasted garbage was transcript rows with LiveSidebar rails and the
 * activity panel's border on the same cells — a terminal-native drag copies
 * screen cells, so the fix removes the neighbours instead of filtering a
 * selection: `/copy` paints the transcript full-screen from a string, and
 * `/copy last|cmd|all` puts that string on the clipboard with no screen at all.
 *
 * ui/__smoke__/copy-view-probe.mjs renders the real frame; this pins the parts
 * `npm test` can see without a renderer.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyTextFromMessages,
  lastReplyText,
  lastCommandText,
  toolLines,
} from '../src/utils/copy-text.js';

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(uiRoot, rel), 'utf8');
const app = read('src/App.jsx');
const copyScreen = read('src/components/CopyScreen.jsx');
const menu = read('src/components/MenuPalette.jsx');

const CMD = '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin';
const ANSWER = 'Wrote META_PAGE_TOKEN into server/.env (mode 600) and never printed it.';

const messages = [
  { role: 'user', text: 'add the meta page token to our env quietly' },
  {
    role: 'assistant',
    rounds: [
      {
        thinking: 'the operator wants the key stored, not echoed',
        tools: [{ name: 'exec_shell', args: { command: CMD }, result: 'ok\n2 keys present', ms: 240 }],
      },
      { text: ANSWER, tools: [] },
    ],
  },
];

const DRAWN = /[│╭╮╰╯┬┴├┤┼━┃┏┓┗┛╔╗╚╝]/;

test('the copy is the transcript content and nothing else', () => {
  const text = copyTextFromMessages(messages);
  assert.ok(text.includes(ANSWER), 'the answer is there');
  assert.ok(text.includes(CMD), 'the command is there, whole');
  assert.ok(text.includes('2 keys present'), 'the tool output is there');
  assert.ok(!DRAWN.test(text), 'no rail or border glyph from a panel');
  assert.ok(!/⚡ Activity|◈ LIVE|▶ Output|⟪composer⟫/.test(text), 'no panel, sidebar or hint text');
  assert.ok(!text.includes('not echoed'), 'reasoning is not content');
});

test('the newest answer and the newest command come out bare', () => {
  assert.equal(lastReplyText(messages), ANSWER);
  assert.equal(lastCommandText(messages), CMD);
  assert.equal(lastCommandText([{ role: 'assistant', text: 'no tools here' }]), '');
});

test('a tool with no result says so instead of inventing output', () => {
  const lines = toolLines({ name: 'exec_shell', args: { command: 'ls' } });
  assert.deepEqual(lines, ['$ exec_shell ls', '  (no result yet)']);
});

test('a long transcript states the real number of lines it left out', () => {
  const all = copyTextFromMessages(messages);
  const cut = copyTextFromMessages(messages, { maxLines: 3 });
  assert.equal(cut.split('\n')[0], `… ${all.split('\n').length - 3} earlier line(s) not shown`);
});

test('real output that merely looks like a rail is preserved, not filtered', () => {
  const withRail = [{ role: 'assistant', rounds: [{ text: '', tools: [{ name: 'sh', args: { command: 'x' }, result: '│ channel 5 ok │' }] }] }];
  assert.ok(copyTextFromMessages(withRail).includes('│ channel 5 ok │'), 'data is not chrome');
});

test('/copy opens the grid view and its verbs copy directly', () => {
  const start = app.indexOf("case '/copy'");
  assert.ok(start > -1, 'the command exists');
  const block = app.slice(start, start + 1200);
  assert.ok(block.includes('openCopyView()'), 'bare /copy paints the full-screen view');
  assert.ok(block.includes("copyNow('last')") && block.includes("copyNow('cmd')") && block.includes("copyNow('all')"), 'last / cmd / all');
  assert.ok(app.includes('key.ctrl && key.name === \'y\''), 'Ctrl+Y copies the last answer');
  assert.ok(app.includes('if (copyView) {'), 'the view is a render branch');
  assert.ok(/if \(copyView\)[\s\S]{0,400}setCopyView\(null\)/.test(app), 'esc closes the view');
  assert.ok(app.includes("import { copyToClipboard } from './utils/clipboard.js'"), 'the honest clipboard helper is used');
});

test('the copy view draws no frame of its own', () => {
  assert.ok(copyScreen.includes('output grids only'), 'it says what it holds');
  assert.ok(!/border:\s*true/.test(copyScreen), 'no border — a frame would put rails back on every row');
  const bodyStart = copyScreen.indexOf('<scrollbox');
  assert.ok(bodyStart > -1, 'the body scrolls');
  const body = copyScreen.slice(bodyStart, copyScreen.indexOf('</scrollbox>'));
  assert.equal((body.match(/<text/g) || []).length, 1, 'one text node: nothing for a drag to weld a label onto');
});

test('the menu lists it beside the other commands', () => {
  assert.ok(menu.includes("cmd: '/copy'"), '/menu has an entry');
});
