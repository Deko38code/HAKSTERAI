/* The caret belongs to the renderer; raw image draws have to give it back.
 *
 * The terminal cursor is this app's text caret — the renderer parks it on the
 * composer's insertion point after every frame, and kitty placements are aimed
 * by moving that same cursor. A placement that does not restore it leaves the
 * caret sitting on the picture, re-parked there on every repaint, which the owner
 * reported as "when i type sometime in cli it glitches the cursor tweaks til i
 * hit buttons or esc" (2026-12-29). These tests pin the save/restore contract so
 * it cannot regress quietly when a new component learns to draw an image.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const kitty = require('../../src/kitty-graphics.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const COMPONENTS = path.join(here, '..', 'src', 'components');

/** Collect what a sequence writes, as one string. */
function capture() {
  const out = [];
  return { out, write: (s) => { out.push(String(s)); }, text: () => out.join('') };
}

test('the save/restore pair is the terminal save/restore cursor sequence', () => {
  const sink = capture();
  kitty.saveCursor(sink.write);
  kitty.restoreCursor(sink.write);
  assert.equal(sink.text(), '\x1b7\x1b8');
});

test('withSavedCursor brackets the drawing and leaves the caret where it was', () => {
  const sink = capture();
  kitty.withSavedCursor((write) => {
    kitty.moveCursor(7, 3, write);
    write('IMAGE');
  }, sink.write);

  const text = sink.text();
  assert.ok(text.startsWith('\x1b7'), `sequence must open with the save: ${JSON.stringify(text)}`);
  assert.ok(text.endsWith('\x1b8'), `sequence must end with the restore: ${JSON.stringify(text)}`);
  assert.ok(text.includes('\x1b[7;3H'), 'the aim still happens, inside the saved window');
  assert.ok(text.includes('IMAGE'));
});

test('a failed draw still restores the caret', () => {
  const sink = capture();
  assert.throws(
    () => kitty.withSavedCursor(() => { throw new Error('placement failed'); }, sink.write),
    /placement failed/,
  );
  assert.equal(sink.text(), '\x1b7\x1b8');
});

test('withSavedCursor hands back the drawing result', () => {
  const sink = capture();
  const placed = kitty.withSavedCursor(() => ({ id: 1 }), sink.write);
  assert.deepEqual(placed, { id: 1 });
});

test('every component that aims the cursor does it through withSavedCursor', () => {
  const files = fs.readdirSync(COMPONENTS).filter((f) => f.endsWith('.jsx'));
  const offenders = [];
  for (const file of files) {
    const src = fs.readFileSync(path.join(COMPONENTS, file), 'utf8');
    if (!/\bmoveCursor\(/.test(src)) continue;
    // A raw move outside the wrapper is the bug this test exists for.
    const wrapped = /withSavedCursor\(/.test(src);
    if (!wrapped) offenders.push(file);
  }
  assert.deepEqual(offenders, [], 'components moving the terminal cursor without restoring it');
});

test('no component still pairs pause() with a resume() that cannot follow it', () => {
  const files = fs.readdirSync(COMPONENTS).filter((f) => f.endsWith('.jsx'));
  const offenders = [];
  for (const file of files) {
    const src = fs.readFileSync(path.join(COMPONENTS, file), 'utf8');
    // renderer.resume() only pairs with suspend(); after pause() it throws and
    // the catch hid it, leaving the render loop halted for the whole session.
    if (/renderer\.pause\(\)/.test(src) && /renderer\.resume\(\)/.test(src)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], 'components pausing the renderer and "resuming" it the wrong way');
});
