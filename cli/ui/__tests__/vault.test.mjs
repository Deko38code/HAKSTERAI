/* The vault — passwords and API keys entered over the whole screen.
 *
 * Owner, 2026-12-16: "my password and secrets env keys get stored to box in our
 * cli it should prompt pop out menu overlay over screen in guake terminal to
 * let me enter passwords for agents hakster etc".
 *
 * What is pinned here, because each one is a claim that can silently regress:
 *   1. the window is a full-terminal frame (a render branch that replaces the
 *      body), not a box appended under the transcript that a Guake drop-down
 *      pushes off screen;
 *   2. `/vault` opens it, the menu owns the keyboard, and a row opens the
 *      masked prompt without ever rendering a value;
 *   3. a saved key reaches this session's environment as well as the file;
 *   4. `~/.secrets.env` is actually READ at boot — the half that was missing:
 *      a key could be stored and nothing in the CLI ever loaded it;
 *   5. the built bundle carries the change (a source edit that was never
 *      rebuilt has not shipped, §43/§50.2).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import secretEnv from '../../src/secret-env.js';
import { secretSlots, setSecret, listSecretNames } from '../src/utils/secrets.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.join(here, '..', '..');
const readCli = (...p) => fs.readFileSync(path.join(cliRoot, ...p), 'utf8');
const read = (...p) => fs.readFileSync(path.join(here, '..', ...p), 'utf8');

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakster-vault-test-'));
  return { dir, file: path.join(dir, '.secrets.env'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('the vault is a full-terminal frame that draws the brand mark', () => {
  const src = read('src', 'components', 'VaultScreen.jsx');
  assert.match(src, /from '\.\/HeroLogo\.jsx'/, 'no brand import');
  assert.match(src, /<BrandLine\b/, 'brand line not drawn');
  // Full-terminal: the frame takes the terminal's width and height, not a
  // natural-height box that can be pushed off a short screen.
  assert.match(src, /width: w,\s*\n\s*height: h,/, 'the vault frame does not claim the full terminal');
  assert.match(src, /overflow: 'hidden'/, 'the frame can spill outside the terminal');
  // The menu rows carry a label, a state and a colour — never a value.
  assert.doesNotMatch(src, /row\.value/, 'the vault renders a value');
});

test('/vault opens the vault and owns the keyboard; rows open the masked prompt', () => {
  const app = read('src', 'App.jsx');
  assert.match(app, /import VaultScreen from '\.\/components\/VaultScreen\.jsx'/, 'VaultScreen not imported');
  assert.match(app, /case '\/vault': \{/, '/vault is not a command');
  assert.match(app, /setVaultMenu\(\{ idx: 0 \}\)/, '/vault does not open the menu');
  // The render branch replaces the body while any vault stage is open.
  const branch = app.slice(app.indexOf('if (vaultMenu || dangerSetup || secretSetup)'), app.indexOf('if (vaultMenu || dangerSetup || secretSetup)') + 1600);
  assert.match(branch, /<VaultScreen\b/, 'the vault branch does not render VaultScreen');
  assert.match(branch, /<DangerPasswordPrompt\b/, 'the approval-password window is not reachable from the vault');
  assert.match(branch, /<SecretPrompt\b/, 'the API-key window is not reachable from the vault');
  // A vault row opens a masked prompt.
  assert.match(app, /if \(row && row\.kind === 'password'\) \{ setDangerSetup\(true\); return; \}/, 'password row does nothing');
  assert.match(app, /if \(row && row\.kind === 'secret'\) \{ setSecretSetup\(\{ name: row\.name \|\| '' \}\); return; \}/, 'secret row does nothing');
  // Esc from a prompt opened by the menu goes back to the menu, not to chat.
  assert.match(app, /const cancelVaultPrompt = useCallback\(/, 'no cancel path back to the menu');
});

test('a key saved in the vault is live in this session, not only on disk', () => {
  const app = read('src', 'App.jsx');
  assert.match(app, /applySecretToEnv\(name, value\)/, 'a saved key is not applied to this session');
  const r = secretEnv.applySecretToEnv('VAULT_LIVE_KEY', 'abc123', {});
  assert.equal(r.ok, true);
});

test('secretSlots reports the real set/unset state and never a value', () => {
  const t = tempDir();
  try {
    setSecret('OPENAI_API_KEY', 'sk-test-value-123', { file: t.file });
    setSecret('SOMETHING_CUSTOM', 'abc', { file: t.file });
    const slots = secretSlots(t.file);
    const openai = slots.find((s) => s.name === 'OPENAI_API_KEY');
    const anthropic = slots.find((s) => s.name === 'ANTHROPIC_API_KEY');
    const custom = slots.find((s) => s.name === 'SOMETHING_CUSTOM');
    assert.equal(openai.set, true, 'a name in the file does not read as set');
    assert.equal(anthropic.set, false, 'a name not in the file reads as set');
    assert.ok(custom, 'a name outside the offered list disappeared');
    const flat = JSON.stringify(slots);
    assert.equal(flat.includes('sk-test-value-123'), false, 'a value leaked into the slot list');
    assert.doesNotMatch(flat, /"value"/, 'slots carry a value field');
  } finally {
    t.cleanup();
  }
});

test('the secrets file is parsed like the shell script writes it', () => {
  const t = tempDir();
  try {
    fs.writeFileSync(t.file, [
      '# a comment',
      'export A_KEY=plainvalue',
      'B_KEY="quoted value keeps spaces"',
      "C_KEY='single quoted'",
      'D_KEY=trailing # dropped',
      'not a line',
      '',
    ].join('\n'), { mode: 0o600 });
    const pairs = Object.fromEntries(secretEnv.parseSecretsText(fs.readFileSync(t.file, 'utf8')));
    assert.equal(pairs.A_KEY, 'plainvalue');
    assert.equal(pairs.B_KEY, 'quoted value keeps spaces');
    assert.equal(pairs.C_KEY, 'single quoted');
    assert.equal(pairs.D_KEY, 'trailing');
    assert.equal(Object.keys(pairs).length, 4);
  } finally {
    t.cleanup();
  }
});

test('an explicit environment is never overwritten by the file', () => {
  const t = tempDir();
  try {
    fs.writeFileSync(t.file, 'export SHARED_KEY=from-file\nNEW_KEY=from-file\n', { mode: 0o600 });
    const env = { SHARED_KEY: 'from-shell' };
    const r = secretEnv.loadSecretsIntoEnv({ env, file: t.file });
    assert.equal(env.SHARED_KEY, 'from-shell', 'the shell value was clobbered');
    assert.equal(env.NEW_KEY, 'from-file', 'a missing name was not loaded');
    assert.equal(r.loaded, 1);
    assert.equal(r.kept, 1);
    // The result never carries a value.
    assert.equal(JSON.stringify(r).includes('from-file'), false, 'the loader returned a value');
    assert.deepEqual(r.names.sort(), ['NEW_KEY', 'SHARED_KEY']);
  } finally {
    t.cleanup();
  }
});

test('a missing secrets file is no secrets, not a crash', () => {
  const env = {};
  const r = secretEnv.loadSecretsIntoEnv({ env, file: path.join(os.tmpdir(), 'definitely-not-here-42', '.secrets.env') });
  assert.equal(r.ok, false);
  assert.equal(r.loaded, 0);
  assert.deepEqual(env, {});
});

test('the CLI and the TUI both load the file at boot', () => {
  const idx = readCli('index.js');
  const entry = readCli('tui-entry.mjs');
  assert.match(idx, /require\('\.\/src\/secret-env'\)\.loadSecretsIntoEnv\(\)/, 'the text CLI never loads ~/.secrets.env');
  assert.match(entry, /loadSecretsIntoEnv/, 'the TUI entry never loads ~/.secrets.env');
});

test('the built bundle carries the vault', () => {
  const bundle = readCli('ui-fb.mjs');
  // esbuild escapes the middle dot (\xB7), so the markers are plain ASCII.
  assert.match(bundle, /values never shown/, 'ui-fb.mjs was not rebuilt with the vault');
  assert.match(bundle, /secretSlots/, 'ui-fb.mjs does not carry the slot list');
  assert.match(bundle, /applySecretToEnv/, 'ui-fb.mjs does not apply a saved key to the session');
  assert.match(bundle, /loadSecretsIntoEnv|secrets\.env/, 'ui-fb.mjs does not carry the secrets path');
});
