/* Tests for entering an API key from inside the CLI.
 *
 * Owner, 2026-12-04: "just build in our cli a prompt to show for our keys
 * secrets etc". `~/bin/secret-add` needs a real terminal for its hidden prompt,
 * so from a dashboard shell it only ever answered "no terminal on stdin". The
 * window has to write the SAME file, in the SAME format, at the SAME mode —
 * otherwise it is a second intake path that quietly disagrees with the first,
 * which is how a key ends up saved where nothing reads it.
 *
 * The properties pinned here are the ones that would hurt if they drifted:
 *   - mode 600 on the file itself (not just the temp copy);
 *   - the file's own `export` style survives;
 *   - an existing name is refused unless the caller explicitly replaces it;
 *   - no value is ever returned, echoed or left behind in a temp file;
 *   - the window never renders the value, only its length;
 *   - the command is actually reachable (`/secret`) and owns the keyboard while
 *     it is open, exactly as the approval-password window does.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  hasSecret,
  listSecretNames,
  maskSecret,
  secretsState,
  secretsStyle,
  setSecret,
} from '../src/utils/secrets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(here, '..', ...p), 'utf8');

function tempFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakster-secret-test-'));
  const file = path.join(dir, '.secrets.env');
  if (contents != null) fs.writeFileSync(file, contents, { mode: 0o600 });
  return { dir, file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('a new secret is written at mode 600 and is readable under its own name', () => {
  const t = tempFile(null);
  try {
    const r = setSecret('ALPACA_API_KEY', 'PKTESTVALUE123456', { file: t.file });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.equal((fs.statSync(t.file).mode & 0o777).toString(8), '600');
    assert.deepEqual(listSecretNames(t.file), ['ALPACA_API_KEY']);
    assert.equal(hasSecret('ALPACA_API_KEY', t.file), true);
    assert.equal(hasSecret('OTHER_KEY', t.file), false);
  } finally {
    t.cleanup();
  }
});

test('the file keeps its own export convention', () => {
  const t = tempFile('export FIRST_KEY=one\n');
  try {
    const r = setSecret('SECOND_KEY', 'two', { file: t.file });
    assert.equal(r.ok, true);
    assert.equal(r.style, 'export');
    const text = fs.readFileSync(t.file, 'utf8');
    assert.equal(secretsStyle(text), 'export');
    assert.match(text, /^export FIRST_KEY=one$/m, 'an existing line was rewritten');
    assert.match(text, /^export SECOND_KEY=two$/m, 'the new line lost its export prefix');
  } finally {
    t.cleanup();
  }
});

test('a bare-styled file stays bare', () => {
  const t = tempFile('FIRST_KEY=one\n');
  try {
    setSecret('SECOND_KEY', 'two', { file: t.file });
    assert.equal(secretsStyle(fs.readFileSync(t.file, 'utf8')), 'bare');
    assert.match(fs.readFileSync(t.file, 'utf8'), /^SECOND_KEY=two$/m);
  } finally {
    t.cleanup();
  }
});

test('an existing name is refused unless replace is explicit', () => {
  const t = tempFile('export KEEP_ME=original\n');
  try {
    const refuse = setSecret('KEEP_ME', 'changed', { file: t.file });
    assert.equal(refuse.ok, false);
    assert.equal(refuse.reason, 'exists');
    assert.match(fs.readFileSync(t.file, 'utf8'), /^export KEEP_ME=original$/m, 'the refusal still wrote');

    const replaced = setSecret('KEEP_ME', 'changed', { file: t.file, replace: true });
    assert.equal(replaced.ok, true);
    assert.equal(replaced.replaced, true);
    assert.match(fs.readFileSync(t.file, 'utf8'), /^export KEEP_ME=changed$/m);
    // Replacing must not duplicate the name — two assignments means the last
    // one wins silently, which is the bug a rewrite introduces.
    assert.equal(listSecretNames(t.file).filter((n) => n === 'KEEP_ME').length, 1);
  } finally {
    t.cleanup();
  }
});

test('a bad name and an empty value are refused', () => {
  const t = tempFile(null);
  try {
    assert.deepEqual(setSecret('1LEADING_DIGIT', 'v', { file: t.file }), { ok: false, reason: 'invalid-name' });
    assert.deepEqual(setSecret('HAS-DASH', 'v', { file: t.file }), { ok: false, reason: 'invalid-name' });
    assert.deepEqual(setSecret('', 'v', { file: t.file }), { ok: false, reason: 'invalid-name' });
    assert.deepEqual(setSecret('GOOD_NAME', '', { file: t.file }), { ok: false, reason: 'empty' });
    assert.deepEqual(setSecret('GOOD_NAME', '\r\n', { file: t.file }), { ok: false, reason: 'empty' });
    assert.equal(fs.existsSync(t.file), false, 'a refusal created the file anyway');
  } finally {
    t.cleanup();
  }
});

test('a trailing newline from a paste is trimmed, inner characters are kept', () => {
  const t = tempFile(null);
  try {
    setSecret('PASTED_KEY', 'abc def=123\r\n', { file: t.file });
    assert.match(fs.readFileSync(t.file, 'utf8'), /^PASTED_KEY=abc def=123$/m);
  } finally {
    t.cleanup();
  }
});

test('no value or temp file is ever returned or left behind', () => {
  const t = tempFile(null);
  try {
    // Deliberately not key-shaped: this proves the value does not leak, and a
    // fixture that looks like a key would trip the commit scanner for nothing.
    const raw = 'notakey_just_a_long_test_value';
    const r = setSecret('STRIPE_KEY', raw, { file: t.file });
    assert.equal(r.ok, true);
    assert.equal(JSON.stringify(r).includes(raw), false, 'the result carried the value');
    assert.equal(r.length, raw.length);
    assert.ok(r.mask, 'no masked confirmation');
    const leftovers = fs.readdirSync(t.dir).filter((n) => n !== '.secrets.env');
    assert.deepEqual(leftovers, [], 'the temp file was left behind');
  } finally {
    t.cleanup();
  }
});

test('the mask shows a recognised prefix and the length, never the value', () => {
  const out = maskSecret('sk_live_abcdef');
  assert.match(out, /^sk_live_/);
  assert.match(out, /14 chars/);
  assert.equal(out.includes('abcdef'), false);
  const plain = maskSecret('plainvalue');
  assert.equal(plain.includes('plainvalue'), false);
  assert.match(plain, /10 chars/);
});

test('secretsState reports names, the file and its mode — no values', () => {
  const t = tempFile('export A_KEY=one\nexport B_KEY=two\n');
  try {
    const s = secretsState(t.file);
    assert.deepEqual(s.names, ['A_KEY', 'B_KEY']);
    assert.equal(s.count, 2);
    assert.equal(s.mode, '600');
    assert.equal(JSON.stringify(s).includes('one'), false);
  } finally {
    t.cleanup();
  }
});

/* The window and its wiring, pinned by source: neither can be exercised
 * without a real terminal, and the properties that matter are structural. */
const promptSource = read('src', 'components', 'SecretPrompt.jsx');
const appSource = read('src', 'App.jsx');
const menuSource = read('src', 'components', 'MenuPalette.jsx');

test('the window masks the value and never renders it', () => {
  assert.match(promptSource, /'[*]'\.repeat\(value\.length\)/, 'the value is not masked');
  // A raw interpolation of the value into a <text> would put it on screen.
  assert.doesNotMatch(promptSource, /\{value\}/, 'the value is rendered directly');
  assert.match(promptSource, /typed hidden/, 'the hidden state is not stated');
});

test('the window asks before overwriting an existing name', () => {
  assert.match(promptSource, /hasSecret\(/, 'the window does not check the file for the name');
  assert.match(promptSource, /'confirm'/, 'there is no confirm step');
  assert.match(promptSource, /enter overwrites/, 'the confirm step does not say what it does');
});

test('/secret is reachable and owns the keyboard while open', () => {
  assert.match(appSource, /case '\/secret':/, '/secret is not handled');
  assert.match(appSource, /setSecretSetup\(\{ name/, '/secret does not open the window');
  assert.match(appSource, /dangerSetup \|\| secretSetup\) return;/, 'the window does not own the keyboard');
  assert.match(appSource, /!dangerSetup && !secretSetup/, 'the composer still takes focus under the window');
  assert.match(appSource, /\/danger \/secret/, '/help does not list the command');
});

test('the menu offers it beside the approval password', () => {
  assert.match(menuSource, /cmd: '\/secret'/, 'the menu has no /secret row');
});

test('saving reports the masked confirmation, not the value', () => {
  assert.match(appSource, /const saveSecret = useCallback/, 'the save handler is missing');
  const handler = appSource.slice(appSource.indexOf('const saveSecret'));
  assert.match(handler, /r\.mask/, 'the notice does not carry the mask');
  assert.doesNotMatch(handler.slice(0, 800), /\$\{value\}|\$\{v\}/, 'the notice interpolates the value');
});
