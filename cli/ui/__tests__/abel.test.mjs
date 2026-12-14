/* Abel on OUR locked model, with our real tools.
 *
 * Owner (2026-12-14): "wire our deepseek to abel" → "i want him in terminal"
 * → "he not starting when i type abel" → "fix him to use all tools not talk
 * seductive".
 *
 * These pin the four things that make `abel` / `/abel` work, so a later edit
 * cannot drift them: the wire model and relay stay the locked literals
 * (CLAUDE.md §22, §35); the default card is the operator (tools, not roleplay);
 * the tool surface is the CLI's own registry; and the cards stay verbatim with
 * personas/abel.json — one source, no drift (§50 "verify the delivery path").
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
  OPERATOR_PROMPT,
  bareGreetingReply,
  systemPrompt,
  startSession,
  setTools,
  toolsLoaded,
  toolSchemas,
  executeTool,
  abelTurn,
} from '../../src/abel.js';
import toolsModule from '../../tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cardPath = path.join(here, '..', '..', '..', 'personas', 'abel.json');
const bundle = path.join(here, '..', '..', 'ui-fb.mjs');

test('the relay and wire model are the locked literals (§22, §35)', () => {
  assert.equal(RELAY, 'http://127.0.0.1:11434');
  assert.equal(WIRE_MODEL, 'deepseek-v4.1-flash:cloud');
});

test('the default card is the operator — tools, not roleplay', () => {
  assert.equal(ABEL_DEFAULT, 'operator');
  assert.ok(ABEL_CARDS[ABEL_DEFAULT], 'default card present');
  assert.equal(ABEL_CARDS[ABEL_DEFAULT].mode, 'operator');
  assert.equal(ABEL_CARDS[ABEL_DEFAULT].greeting, null, 'no opening scene in operator mode');
});

test('operator mode answers a bare greeting locally — the model never speaks', () => {
  // Owner (2026-12-14): "Yo" drew a roleplay scene. The greeting is answered by
  // the code now, not by the prompt, so no bundle, prompt or sampling drift can
  // perform it again.
  for (const line of ['Yo', 'yo', 'hi', 'Hey Abel', 'good morning, abel', 'ok']) {
    assert.equal(bareGreetingReply(line, 'operator'), 'Ready. What do you need?', `${line} → one line`);
  }
  // Anything carrying a task, a path or a question is NOT a greeting.
  for (const line of ['yo check nginx', 'hello, show me disk usage', 'hey what is my ip', 'abel', '']) {
    assert.equal(bareGreetingReply(line, 'operator'), null, `${JSON.stringify(line)} goes to the model`);
  }
  // A roleplay card keeps its scene.
  assert.equal(bareGreetingReply('Yo', 'roleplay'), null);
});

test('the operator prompt is operational, never a roleplay character', () => {
  const p = systemPrompt(ABEL_CARDS.operator);
  assert.equal(p, OPERATOR_PROMPT);
  assert.doesNotMatch(p, /You are .+, a roleplay character/i, 'not cast as a character');
  assert.doesNotMatch(p, /Stay in character/i);
  assert.doesNotMatch(p, /\*asterisks\*/i);
  assert.match(p, /tool/i);
  assert.match(p, /not a roleplay character/i);
  for (const tool of ['read_file', 'run_command', 'grep', 'fetch_url']) {
    assert.ok(p.includes(tool), `operator prompt names ${tool}`);
  }
});

test('every card names its own character and keeps its greeting', () => {
  for (const [key, card] of Object.entries(ABEL_CARDS)) {
    assert.ok(card.name, `${key} has a name`);
    assert.match(systemPrompt(card), new RegExp(card.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('a roleplay card still gets its character prompt and opening scene', () => {
  const p = systemPrompt(ABEL_CARDS['yollo-rpg']);
  assert.match(p, /roleplay character/);
  const s = startSession('yollo-rpg');
  assert.equal(s.mode, 'roleplay');
  assert.equal(s.messages[1].role, 'assistant');
  assert.equal(s.messages[1].content, s.card.greeting);
});

test('the tool surface is the CLI registry, in OpenAI function-call form', () => {
  // Each surface injects the registry (cli/tools.js) rather than abel.js
  // requiring it: the TUI bundle must never inline tools.js and with it the
  // guards' __dirname (§38.1, §55.2, §50.2).
  assert.equal(setTools(toolsModule), true, 'the CLI registry is accepted');
  assert.equal(toolsLoaded(), true);
  const tools = toolSchemas();
  assert.ok(Array.isArray(tools) && tools.length > 10, 'a real tool set, not a stub');
  for (const t of tools) {
    assert.equal(t.type, 'function');
    assert.ok(t.function && t.function.name, 'tool has a name');
    assert.ok(t.function.parameters, 'tool has a parameter schema');
  }
  const names = tools.map((t) => t.function.name);
  for (const want of ['read_file', 'write_file', 'edit_file', 'run_command', 'grep', 'glob', 'list_dir', 'fetch_url', 'search_web']) {
    assert.ok(names.includes(want), `tool set includes ${want}`);
  }
  assert.equal(typeof executeTool, 'function');
  assert.equal(typeof abelTurn, 'function');
});

test('the cards are verbatim with personas/abel.json', () => {
  const src = JSON.parse(fs.readFileSync(cardPath, 'utf8'));
  assert.equal(src.default, ABEL_DEFAULT);
  for (const [key, card] of Object.entries(src.personas)) {
    assert.ok(ABEL_CARDS[key], `runtime has card ${key}`);
    assert.equal(ABEL_CARDS[key].name, card.name, `${key} name matches`);
    assert.equal(ABEL_CARDS[key].greeting, card.greeting, `${key} greeting matches`);
    assert.equal(ABEL_CARDS[key].mode, card.mode, `${key} mode matches`);
  }
  assert.equal(Object.keys(ABEL_CARDS).length, Object.keys(src.personas).length);
});

test('an operator session opens with the prompt and no assistant line', () => {
  const s = startSession(ABEL_DEFAULT);
  assert.equal(s.key, ABEL_DEFAULT);
  assert.equal(s.mode, 'operator');
  assert.equal(s.messages.length, 1, 'system prompt only — no greeting');
  assert.equal(s.messages[0].role, 'system');
  assert.ok(s.messages[0].content.includes(s.card.name));
});

test('an unknown card falls back to the default instead of throwing', () => {
  const s = startSession('no-such-card');
  assert.equal(s.key, ABEL_DEFAULT);
});

test('the built bundle carries Abel, the tool loop and the bare `abel` interception', () => {
  // §50.2: the TUI is bundled, so the edit is only real once ui-fb.mjs has it.
  const js = fs.readFileSync(bundle, 'utf8');
  assert.ok(js.includes('deepseek-v4.1-flash:cloud'), 'bundle carries the locked wire model');
  assert.ok(js.includes("case '/abel'") || js.includes('"/abel"'), 'bundle carries the /abel command');
  assert.ok(js.includes('still answering the last line'), 'bundle carries the /abel turn guard');
  // esbuild escapes non-ASCII when it writes the bundle, so the gear can be
  // either the literal or its ⚙ form — both mean the note is in there.
  assert.ok(js.includes('⚙ ') || js.includes('\\u2699'), 'bundle carries the per-tool activity note');
  // The registry stays OUT of the bundle: inlining it would inline the guards,
  // whose repo root comes from __dirname — undefined in this ESM build.
  assert.ok(!js.includes('guardSelfConfig'), 'the self-config guard is not bundled (runtime-injected)');
  assert.ok(!js.includes('guardBotDelete'), 'the bot-delete guard is not bundled (runtime-injected)');
});
