/* Abel on OUR locked model.
 *
 * Owner (2026-12-14): "wire our deepseek to abel", then "i want him in
 * terminal", then "he not starting when i type abel".
 *
 * These pin the three things that make `abel` / `/abel` work, so a later edit
 * cannot drift them: the wire model and relay stay the locked literals
 * (CLAUDE.md §22, §35), every card still names its own character and greeting,
 * and the cards stay verbatim with personas/abel.json — one source, no drift
 * (§50 "verify the delivery path").
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RELAY,
  WIRE_MODEL,
  ABEL_DEFAULT,
  ABEL_CARDS,
  systemPrompt,
  startSession,
} from '../../src/abel.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cardPath = path.join(here, '..', '..', '..', 'personas', 'abel.json');
const bundle = path.join(here, '..', '..', 'ui-fb.mjs');

test('the relay and wire model are the locked literals (§22, §35)', () => {
  assert.equal(RELAY, 'http://127.0.0.1:11434');
  assert.equal(WIRE_MODEL, 'deepseek-v4.1-flash:cloud');
});

test('the default card is one of the scraped cards', () => {
  assert.ok(ABEL_CARDS[ABEL_DEFAULT], 'default card present');
  assert.equal(ABEL_DEFAULT, 'yollo-rpg');
});

test('every card names its own character and keeps its greeting', () => {
  for (const [key, card] of Object.entries(ABEL_CARDS)) {
    assert.ok(card.name, `${key} has a name`);
    assert.match(systemPrompt(card), new RegExp(card.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('the cards are verbatim with personas/abel.json', () => {
  const src = JSON.parse(fs.readFileSync(cardPath, 'utf8'));
  assert.equal(src.default, ABEL_DEFAULT);
  for (const [key, card] of Object.entries(src.personas)) {
    assert.ok(ABEL_CARDS[key], `runtime has card ${key}`);
    assert.equal(ABEL_CARDS[key].name, card.name, `${key} name matches`);
    assert.equal(ABEL_CARDS[key].greeting, card.greeting, `${key} greeting matches`);
  }
  assert.equal(Object.keys(ABEL_CARDS).length, Object.keys(src.personas).length);
});

test('a session opens with the system prompt and the greeting', () => {
  const s = startSession(ABEL_DEFAULT);
  assert.equal(s.key, ABEL_DEFAULT);
  assert.equal(s.messages[0].role, 'system');
  assert.ok(s.messages[0].content.includes(s.card.name));
  assert.equal(s.messages[1].role, 'assistant');
  assert.equal(s.messages[1].content, s.card.greeting);
});

test('an unknown card falls back to the default instead of throwing', () => {
  const s = startSession('no-such-card');
  assert.equal(s.key, ABEL_DEFAULT);
});

test('the built bundle carries Abel and the bare `abel` interception', () => {
  // §50.2: the TUI is bundled, so the edit is only real once ui-fb.mjs has it.
  const js = fs.readFileSync(bundle, 'utf8');
  assert.ok(js.includes('deepseek-v4.1-flash:cloud'), 'bundle carries the locked wire model');
  assert.ok(js.includes("case '/abel'") || js.includes('"/abel"'), 'bundle carries the /abel command');
  assert.ok(js.includes('still answering the last line'), 'bundle carries the /abel turn guard');
});
