/* The composer wraps, pastes and copies — and the bar stays at the bottom.
 *
 * Owner, 2026-11-25:
 *   "fix the input bar to always on startup be at bottom not in the middle so
 *    output panels can have space"
 *   "when i type needs to know when to go to new line not go off the screen in
 *    input bar"
 *   "fix the copy & paste don't work" / "in his cli"
 *
 * Three things are pinned here:
 *   1. the row maths the composer and the layout budget both use (pure, tested
 *      directly);
 *   2. pasted bytes survive to the draft with their newlines and without the
 *      terminal's ANSI colour;
 *   3. the wiring that makes the three fixes real — a wrapping textarea with
 *      Enter=send / Shift+Enter=newline, a paste handler that runs before the
 *      textarea's newline-stripping one, Ctrl+C copying a selection instead of
 *      quitting, and a transcript that grows into the leftover rows.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visualRows, composerRows } from '../src/utils/wrap.js';
import { pasteText } from '../src/utils/paste.js';
import { cleanSelectionText, selectionText, joinedSelectionText } from '../src/utils/selection.js';

const uiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(uiRoot, rel), 'utf8');
const composer = read('src/components/Composer.jsx');
const app = read('src/App.jsx');
const transcript = read('src/components/Transcript.jsx');
const clipboard = read('src/utils/clipboard.js');
/* The dashboard's Ctrl+C handler. The full-screen copy view opens its own
 * handler ABOVE it (owner, 2026-12-16 — copy stays inside the output grids), so
 * the first occurrence in the file is the view's, not the session's. */
const ctrlCAt = (() => {
  const first = app.indexOf("key.ctrl && key.name === 'c'");
  return app.indexOf("key.ctrl && key.name === 'c'", first + 1);
})();
/* …and the whole of that handler, up to the next key-owning guard, so a comment
 * added inside it does not push an assertion out of a fixed-size window. */
const ctrlCBlock = (() => {
  const end = app.indexOf('if (dangerSetup || secretSetup) return;', ctrlCAt);
  return app.slice(ctrlCAt, end > ctrlCAt ? end : ctrlCAt + 2600);
})();

/* Owner, 2026-11-26: "fix input bar when i type keeps glitching bad".
 *
 * These numbers are the wrap the real textarea draws, not a character estimate.
 * Measured on the renderer (ui/__smoke__/caret-col-probe.mjs) at terminal width
 * 40, where the box gives the textarea 32 columns:
 *
 *   31 chars → 1 row · 32 chars → 2 rows · 33 chars → 2 rows
 *   63 chars → 3 rows · 64 chars → 3 rows
 *
 * i.e. the usable width is one column less than the box hands over, because the
 * caret needs a cell. The old pins asserted the character count ("exactly full
 * is still one row"), which is exactly the estimate that made the bar allocate
 * one row too few near every wrap boundary — the textarea then scrolled its own
 * content and the top of the draft vanished while typing.
 */
test('rows follow the width the textarea can actually use', () => {
  assert.equal(visualRows('', 40), 1);
  assert.equal(visualRows('short', 40), 1);
  assert.equal(visualRows('x'.repeat(39), 40), 1, 'exactly the usable width is one row');
  assert.equal(visualRows('x'.repeat(40), 40), 2, 'one column over wraps — the caret owns the last cell');
  assert.equal(visualRows('x'.repeat(80), 40), 3);
});

test('a word landing on the boundary is budgeted the row it really takes', () => {
  // Both measured on the renderer: the 32-character phrase is one row plus the
  // caret row when it ends the draft, and two rows once more text follows it.
  assert.equal(visualRows('keeps buffering on the firestick', 32), 2);
  assert.equal(visualRows('keeps buffering on the firestick more', 32), 2);
  assert.equal(visualRows('one two three', 32), 1, 'words that fit still share a row');
});

test('every newline is a row, even an empty one', () => {
  assert.equal(visualRows('a\nb\nc', 40), 3);
  assert.equal(visualRows('a\n\nb', 40), 3);
  assert.equal(visualRows('a\n' + 'x'.repeat(80), 40), 4);
});

test('the cap wins — a pasted novel cannot swallow the transcript', () => {
  assert.equal(visualRows(Array.from({ length: 50 }, () => 'line').join('\n'), 40), 6);
  assert.equal(visualRows('x'.repeat(1000), 40, 6), 6);
  assert.equal(visualRows('x'.repeat(1000), 40, 3), 3);
});

test('the composer height is its chrome plus its wrapped input rows', () => {
  // border top + bottom (2) + ad row (1) + hint row (1)
  assert.equal(composerRows('', 40), 5);
  assert.equal(composerRows('hello', 40), 5);
  assert.equal(composerRows('a\nb', 40), 6);
  assert.equal(composerRows('x'.repeat(200), 40, 6), 10);
});

test('a paste keeps its newlines and loses the terminal colour', () => {
  assert.equal(pasteText({ text: 'one\ntwo' }), 'one\ntwo');
  assert.equal(pasteText('a\r\nb'), 'a\nb');
  assert.equal(pasteText('a\rb'), 'a\nb');
  assert.equal(pasteText('\x1b[32mgreen\x1b[0m\ntext'), 'green\ntext');
  assert.equal(pasteText({ bytes: Buffer.from('x\ny', 'utf8') }), 'x\ny');
  assert.equal(pasteText(null), '');
});

test('the editing surface is a wrapping textarea, Enter sends, Shift+Enter breaks', () => {
  assert.ok(composer.includes('<textarea'), 'the draft is a textarea, not a one-line input');
  assert.ok(composer.includes('wrapMode="word"'), 'word wrap, so a long draft never runs off the edge');
  assert.ok(composer.includes("{ name: 'return', action: 'submit' }"), 'Enter sends');
  assert.ok(composer.includes("{ name: 'return', shift: true, action: 'newline' }"), 'Shift+Enter is the newline');
  assert.ok(composer.includes("{ name: 'return', meta: true, action: 'newline' }"), 'Alt+Enter too — terminals that do not report Shift+Enter still send this');
  assert.ok(composer.includes("{ name: 'linefeed', action: 'newline' }"), 'and Ctrl+J (linefeed) always arrives distinctly');
  assert.ok(composer.includes('visualRows(value, inputWidth'), 'its height follows the wrapped rows');
});

test('the paste handler runs before the textarea handler and cancels it', () => {
  assert.ok(composer.includes('usePaste('), 'the composer listens for paste');
  assert.ok(composer.includes('event.preventDefault()'), 'and cancels the newline-stripping default');
  assert.ok(composer.includes('insertText(text)'), 'inserting what was pasted');
  assert.ok(composer.includes("onChange(el.plainText)"), 'and reporting it to the draft');
});

test('Ctrl+C copies a selection, and only quits with nothing selected', () => {
  assert.ok(app.includes('renderer.hasSelection'), 'checks for a selection first');
  assert.ok(app.includes('copyToClipboard('), 'hands the text to the clipboard helper');
  assert.ok(app.includes('clearSelection()'), 'clears it after copying');
  // The quit path is still there, after the copy attempt.
  const ctrlC = ctrlCBlock;
  assert.ok(ctrlC.includes('agent.abort()'), 'no selection still quits');
  assert.ok(ctrlC.indexOf('copyToClipboard(') < ctrlC.indexOf('agent.abort()'), 'copy is tried first');
});

/* Owner, 2026-12-06: "fix the copy fuction in this cli picks up garbage when
 * copying commands to store keys".
 *
 * Ctrl+C hands over OpenTUI's selection text, and OpenTUI joins EVERY selectable
 * text renderable inside the drag box — same-row segments with no separator —
 * so the card's label row, the sidebar's rails and the composer hint landed in a
 * copied command. These pin the two rules that fix it: scope to the transcript,
 * and strip chrome that is not content. */
const CMD = '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin';

const node = (text, x, y, parent = null) => ({
  text, x, y, parent,
  getSelectedText: () => text,
  isDestroyed: false,
});
const selection = (renderables) => ({
  selectedRenderables: renderables,
  getSelectedText: () => renderables.map((r) => r.getSelectedText()).join(''),
});

test('the cleaner keeps the command and drops the card chrome', () => {
  const pasted = 'HAKSTER-AI · 2.1s\n│ ~/bin/secret-add META_PAGE_TOKEN │\n───\nsystem\n'
    + '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin   ';
  const cleaned = cleanSelectionText(pasted);
  // the label rows and the decoration-only row are chrome; the command is content
  assert.equal(cleaned, '│ ~/bin/secret-add META_PAGE_TOKEN │\n'
    + '~/bin/secret-add META_PAGE_TOKEN --file ~/haksterAi/server/.env --replace --stdin');
  assert.ok(!cleaned.includes('HAKSTER-AI'));
  assert.ok(!/^system$/m.test(cleaned));
  assert.ok(!cleaned.includes('───'));
  // a rail on the same line as content is NOT stripped — that would eat text;
  // the scope in selectionText is what keeps a rail and a command apart.
  assert.ok(cleaned.includes('│ ~/bin/secret-add META_PAGE_TOKEN │'));
});

test('the cleaner never eats real prose, escapes or paragraph breaks', () => {
  const ansied = '\x1b[32mfirst paragraph\x1b[0m\n\nsecond   paragraph   ';
  assert.equal(cleanSelectionText(ansied), 'first paragraph\n\nsecond   paragraph');
  assert.equal(cleanSelectionText('you'), '', 'the card label "you" is chrome');
  assert.equal(cleanSelectionText('you can run it'), 'you can run it', 'prose starting with "you" is content');
});

test('a copy is scoped to the transcript, so a side panel cannot be welded on', () => {
  const transcript = node('', 0, 0);       // the transcript box
  const card = node('', 0, 1, transcript); // its card wrapper
  const cmd = node(CMD, 2, 3, card);
  const rail = node('│ ◈ LIVE', 46, 3);    // a sibling column, outside the transcript
  const text = selectionText(selection([cmd, rail]), transcript);
  assert.equal(text, CMD);
});

test('a selection made outside the transcript still copies its own text', () => {
  const transcript = node('', 0, 0);
  const rail = node('│ ◈ LIVE', 46, 3);
  const pane = node('▶ Output full result here', 46, 4);
  const text = selectionText(selection([rail, pane]), transcript);
  assert.ok(text.includes('▶ Output full result here'), 'the sidebar copy is not swallowed');
});

test('wrapped rows reassemble exactly as OpenTUI joins them', () => {
  const a = node('~/bin/secret-add META_PAGE_TOKEN --file', 2, 2);
  const b = node('~/haksterAi/server/.env --replace --stdin', 2, 3);
  assert.equal(joinedSelectionText([b, a]), `${a.text}\n${b.text}`);
  const left = node('cmd', 0, 0);
  const right = node(' rest', 10, 0);
  assert.equal(joinedSelectionText([right, left]), 'cmd rest', 'same row joins by x, no separator added');
});

test('Ctrl+C copies through the transcript scope, and a selection never quits', () => {
  // The name list may grow (the drag clamp joined it 2026-12-16); what must
  // hold is that the scoped text comes from utils/selection.js.
  assert.ok(/import \{[^}]*\bselectionText\b[^}]*\} from '\.\/utils\/selection\.js'/.test(app));
  assert.ok(app.includes('transcriptBoxRef'), 'the transcript box is captured for the scope');
  assert.ok(app.includes('ref={transcriptBoxRef}'), 'and it is the transcript wrapper that owns it');
  const ctrlC = ctrlCBlock;
  assert.ok(ctrlC.includes('selectionText(selection, transcriptBoxRef.current)'), 'the copy is scoped');
  // The clipboard is the helper, not a bare OSC 52 call: the old direct call
  // returned false on terminals that do not advertise OSC 52, so "copied" was
  // printed with nothing copied. The helper tries a real tool first (owner,
  // 2026-12-16 — the same commit that scopes copy to the output grids).
  assert.ok(ctrlC.includes('copyToClipboard(renderer, text)'), 'hands the text to the clipboard helper');
  assert.ok(ctrlC.indexOf('copyToClipboard(') < ctrlC.indexOf('agent.abort()'), 'copy is tried first');
  assert.ok(clipboard.includes('copyToClipboardOSC52'), 'OSC 52 is still one of the clipboard paths');
  // The header comment names OSC 52 too, so anchor on the guard that actually
  // calls it — the order that matters is the code path, not the prose.
  assert.ok(
    clipboard.indexOf("feed('wl-copy'") < clipboard.indexOf('typeof renderer.copyToClipboardOSC52'),
    'a real clipboard tool is tried before OSC 52',
  );
  // A selection that survives only as chrome must not become a quit.
  assert.ok(/if \(copied \|\| hadSelection\)/.test(ctrlC), 'a selection always returns, never quits');
});

test('the composer budget and the drawn box use one measurement', () => {
  assert.ok(app.includes("import { composerRows as composerHeight } from './utils/wrap.js'"));
  assert.ok(app.includes('composerHeight(draft, composerInputW'), 'the budget follows the real draft');
  assert.ok(composer.includes("import { visualRows } from '../utils/wrap.js'"), 'the box uses the same function');
});

test('the transcript claims leftover rows so the input bar sits on the bottom', () => {
  assert.ok(app.includes('flexGrow: 1, flexShrink: 0, overflow'), 'the transcript wrapper grows');
  assert.ok(app.includes('\n                grow\n'), 'and the Transcript is told to grow');
  assert.ok(transcript.includes("grow = false"), 'Transcript takes the flag');
  assert.ok(transcript.includes('flexGrow: 1, flexShrink: 0, minHeight: budget'), 'never shorter than its budget');
  assert.ok(transcript.includes('const frame = grow'), 'both the empty and populated states use it');
});
