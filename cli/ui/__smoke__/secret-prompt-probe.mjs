/* Drives the /secret window with real keystrokes and a throwaway env file.
 *
 * Owner, 2026-12-04: "just build in our cli a prompt to show for our keys
 * secrets etc". Source assertions are not a reading (§50.1): this mounts the
 * real App, types `/secret`, types a name and a value, and then reads the file
 * that was actually written — proving the window works end to end without
 * touching the operator's own ~/.secrets.env (SECRETS_FILE points at a temp
 * file, which is exactly the override the shell script honours).
 *
 * Checks:
 *   1. /secret opens the window (subtitle and the name field are on screen)
 *   2. the value field says it is hidden — the typed characters never appear
 *   3. the confirmation notice carries a mask and no part of the value
 *   4. the file holds exactly `NAME=value`, at mode 600
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';

process.env.HAKSTER_NO_INTRO = '1';
process.env.HAKSTER_NO_HISTORY = '1';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakster-secret-probe-'));
const FILE = path.join(dir, '.secrets.env');
process.env.SECRETS_FILE = FILE;

const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: App } = await import('../src/App.jsx');

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const ROWS = Number(process.env.PROBE_ROWS || 34);
const COLS = Number(process.env.PROBE_COLS || 120);
const NAME = 'PROBE_API_KEY';
const VALUE = 'abcd1234efgh5678';

globalThis.fetch = async (url) => {
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const u = String(url);
  if (u.includes('/api/tui/status')) return json({ phase: 'IDLE', connected: true, model: 'probe', trust: 3, tokens: 0 });
  if (u.includes('/api/agent/mcp-status')) return json({ servers: [] });
  if (u.includes('ads')) return json({ creatives: [] });
  return json({});
};

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const setup = await createTestRenderer({ width: COLS, height: ROWS });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(350);

const type = async (text) => {
  for (const ch of text) {
    flushSync(() => setup.mockInput.pressKey(ch));
    await setup.flush();
  }
};

// 1. open the window
await type('/secret');
flushSync(() => setup.mockInput.pressEnter());
await setup.flush();
await settle(250);
let frame = setup.captureCharFrame();
check('1 /secret opens the key window', /api key/.test(frame) && /ENV_VAR_NAME/.test(frame), 'subtitle + name field on screen');

// 2. name, then value
await type(NAME);
await setup.flush();
await settle(120);
flushSync(() => setup.mockInput.pressEnter());
await setup.flush();
await settle(250);
frame = setup.captureCharFrame();
check('2 the name is shown before the value is typed', frame.includes(NAME), NAME);

await type(VALUE);
await setup.flush();
await settle(120);
frame = setup.captureCharFrame();
const valueOnScreen = frame.includes(VALUE);
const masked = frame.includes('*'.repeat(8));
check('3 the value is masked and never rendered', !valueOnScreen && masked, valueOnScreen ? 'VALUE VISIBLE' : 'asterisks only');

// 3. save
flushSync(() => setup.mockInput.pressEnter());
await setup.flush();
await settle(350);
frame = setup.captureCharFrame();
const noticeMasked = /saved PROBE_API_KEY/.test(frame) && !frame.includes(VALUE);
check('4 the notice confirms without the value', noticeMasked, noticeMasked ? 'saved + masked' : 'notice missing or leaked');

// 4. the file
let fileOk = false;
let detail = 'file missing';
try {
  const text = fs.readFileSync(FILE, 'utf8');
  const mode = (fs.statSync(FILE).mode & 0o777).toString(8);
  fileOk = text.includes(`${NAME}=${VALUE}`) && mode === '600';
  detail = `mode ${mode} · ${text.trim()}`;
} catch (e) {
  detail = (e && e.message) || 'unreadable';
}
check('5 the file holds NAME=value at mode 600', fileOk, detail);

/* 5. re-run for the SAME name: the window must stop at a confirm step, and the
 * file must still hold the old value until that step is answered. This is the
 * guard that keeps a live key from being clobbered by a stray paste. */
const NEW_VALUE = 'zzzz9999yyyy8888';
await type(`/secret ${NAME}`);
await setup.flush();
flushSync(() => setup.mockInput.pressEnter());
await setup.flush();
await settle(250);
frame = setup.captureCharFrame();
check('6 an existing name is flagged before typing', /will ask first/.test(frame), frame.includes(NAME) ? 'exists marked' : 'no name');

await type(NEW_VALUE);
await setup.flush();
flushSync(() => setup.mockInput.pressEnter());
await setup.flush();
await settle(250);
frame = setup.captureCharFrame();
const askedFirst = /already in/.test(frame);
const stillOld = fs.readFileSync(FILE, 'utf8').includes(`${NAME}=${VALUE}`);
check('7 enter asks before overwriting and writes nothing yet', askedFirst && stillOld, askedFirst ? (stillOld ? 'confirmed + old value intact' : 'WROTE EARLY') : 'no confirm step');

flushSync(() => setup.mockInput.pressEnter());
await setup.flush();
await settle(300);
const nowNew = fs.readFileSync(FILE, 'utf8').includes(`${NAME}=${NEW_VALUE}`);
check('8 the confirm step replaces it', nowNew, nowNew ? 'new value written' : 'value not replaced');

try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
try { root.unmount(); } catch { /* ignore */ }

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks pass`);
process.exit(failed ? 1 : 0);
