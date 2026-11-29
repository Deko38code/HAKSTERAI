#!/usr/bin/env node
/**
 * bot-delete-guard-probe.mjs — pins CLAUDE.md §55 ("a bot is only ever added,
 * never deleted") against the real guard module.
 *
 * Every check runs the real `guardBotDelete()` on a throwaway tree laid out
 * like the live one (`<tmp>/server/data/...`), so the suffix matching the guard
 * uses on the live paths is exercised: refused calls must return a refusal,
 * additive calls must pass, and no refusal may ever echo a token value.
 *
 * Run: node server/__smoke__/bot-delete-guard-probe.mjs
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { guardBotDelete } = require('../../cli/src/bot-delete-guard.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'botguard-'));
const DATA = path.join(ROOT, 'server', 'data');
const KIMCHI = path.join(DATA, 'kimchi-bot');
fs.mkdirSync(KIMCHI, { recursive: true });

const REGISTRY = path.join(DATA, 'ad-bots.json');
const CHATS = path.join(DATA, 'telegram_chat_ids.json');
const WATCH = path.join(KIMCHI, 'watchlist.json');

const SEED = {
  bots: {
    alpha: { name: 'Alpha', platform: 'telegram', slot: 1 },
    bravo: { name: 'Bravo', platform: 'meta', slot: 2 },
  },
  settings: { enabled: true },
};
fs.writeFileSync(REGISTRY, JSON.stringify(SEED, null, 2));
fs.writeFileSync(CHATS, JSON.stringify({ 'TELEGRAM_BOT_TOKEN_1': ['12345'], 'TELEGRAM_BOT_TOKEN_2': ['67890'] }, null, 2));
fs.writeFileSync(WATCH, JSON.stringify({ mint: 'PlaceholderMintAddressForProbeOnly' }, null, 2));
fs.writeFileSync(path.join(DATA, 'telegram-subagents.json'), JSON.stringify({ subagents: { 'fleet-one': { slot: 1 } } }, null, 2));

// Assembled at runtime so no token-shaped literal exists in the file (§48.4).
const SENTINEL = ['123456789', 'AAHfake', 'ProbeOnly'].join(':');

let pass = 0, fail = 0;
function check(label, cond, detail) {
  if (cond) { pass++; console.log('  ✔ ' + label); return; }
  fail++;
  console.log('  ✘ ' + label + (detail ? ' — ' + detail : ''));
}
const refused = (r) => typeof r === 'string' && /bot-delete-guard/.test(r) && /§55/.test(r);
const allowed = (r) => r === null;

console.log('bot-delete-guard probe — CLAUDE.md §55');
console.log('  tree: ' + ROOT);

// ── 1. destructive shell on a bot registry / state ────────────────────────
check('rm ad-bots.json is refused',
  refused(guardBotDelete('exec_shell', { command: `rm -f ${REGISTRY}` }, ROOT)));
check('rm of the registry via a relative path is refused',
  refused(guardBotDelete('exec_shell', { command: 'rm server/data/ad-bots.json' }, ROOT)));
check('mv ad-bots.json away is refused',
  refused(guardBotDelete('exec_shell', { command: `mv ${REGISTRY} /tmp/x.json` }, ROOT)));
check('truncate of a kimchi-bot state file is refused',
  refused(guardBotDelete('exec_shell', { command: `truncate -s 0 ${WATCH}` }, ROOT)));
check('recursive delete of kimchi-bot/ is refused',
  refused(guardBotDelete('exec_shell', { command: `rm -rf ${KIMCHI}` }, ROOT)));
check('rm of the BotFather fleet manifest is refused',
  refused(guardBotDelete('exec_shell', { command: 'rm server/data/telegram-subagents.json' }, ROOT)));
check('write that drops a BotFather-registered bot is refused',
  refused(guardBotDelete('write_file', { file: path.join(DATA, 'telegram-subagents.json'), content: JSON.stringify({ subagents: {} }) }, ROOT)));
check('git rm of the registry is refused',
  refused(guardBotDelete('exec_shell', { command: 'git rm server/data/ad-bots.json' }, ROOT)));
check('find … -delete on the data dir naming the registry is refused',
  refused(guardBotDelete('exec_shell', { command: `find ${DATA} -name ad-bots.json -delete` }, ROOT)));
check('single ">" truncating the registry is refused',
  refused(guardBotDelete('exec_shell', { command: `: > ${REGISTRY}` }, ROOT)));

// ── 2. a token or a slot is the bot ───────────────────────────────────────
check('sed -i deleting a BOT_TOKEN line is refused',
  refused(guardBotDelete('exec_shell', { command: `sed -i '/TELEGRAM_BOT_TOKEN_2/d' ${ROOT}/.env` }, ROOT)));
check('grep -v BOT_TOKEN > .env (drop a bot) is refused',
  refused(guardBotDelete('exec_shell', { command: `grep -v TELEGRAM_BOT_TOKEN_3 ${ROOT}/.env > ${ROOT}/.env.new` }, ROOT)));
const tokenRefusal = guardBotDelete('exec_shell', { command: `sed -i '/TELEGRAM_BOT_TOKEN_2=${SENTINEL}/d' ${ROOT}/.env` }, ROOT);
check('a token value is never echoed in the refusal',
  refused(tokenRefusal) && !String(tokenRefusal).includes(SENTINEL),
  tokenRefusal ? String(tokenRefusal).slice(0, 80) : 'no refusal');

// ── 3. delete-style tools on a bot path ───────────────────────────────────
check('delete_file on the registry is refused',
  refused(guardBotDelete('delete_file', { path: REGISTRY }, ROOT)));
check('remove_file on the kimchi state dir is refused',
  refused(guardBotDelete('remove_file', { path: KIMCHI }, ROOT)));

// ── 4. writes that drop a bot identity ────────────────────────────────────
const dropped = JSON.stringify({ bots: { alpha: SEED.bots.alpha }, settings: { enabled: true } }, null, 2);
check('write_file that drops an existing bot entry is refused',
  refused(guardBotDelete('write_file', { file: REGISTRY, content: dropped }, ROOT)));
check('write_file that drops a bot token from the chat registry is refused',
  refused(guardBotDelete('write_file', { file: CHATS, content: JSON.stringify({ 'TELEGRAM_BOT_TOKEN_1': ['12345'] }) }, ROOT)));
check('edit_file whose replacement removes a bot entry is refused',
  refused(guardBotDelete('edit_file', {
    file: REGISTRY,
    old_string: ',\n    "bravo": {\n      "name": "Bravo",\n      "platform": "meta",\n      "slot": 2\n    }',
    new_string: '',
  }, ROOT)));
check('apply_patch that deletes a bot line is refused',
  refused(guardBotDelete('apply_patch', {
    file: REGISTRY,
    patch: '--- a/server/data/ad-bots.json\n+++ b/server/data/ad-bots.json\n@@\n-    "bravo": { "name": "Bravo", "platform": "meta", "slot": 2 }\n',
  }, ROOT)));

// ── 5. adding is untouched ────────────────────────────────────────────────
const added = JSON.stringify({
  bots: { ...SEED.bots, charlie: { name: 'Charlie', platform: 'telegram', slot: 3 } },
  settings: { enabled: true },
}, null, 2);
check('write_file that ADDS a bot passes',
  allowed(guardBotDelete('write_file', { file: REGISTRY, content: added }, ROOT)));
check('edit_file that renames a bot keeps the entry and passes',
  allowed(guardBotDelete('edit_file', {
    file: REGISTRY,
    old_string: '"name": "Alpha"',
    new_string: '"name": "Alpha Prime"',
  }, ROOT)));
check('appending a bot with >> passes',
  allowed(guardBotDelete('exec_shell', { command: `echo '{"delta":{}}' >> ${REGISTRY}` }, ROOT)));
check('write_file to a registry that does not exist yet passes (purely additive)',
  allowed(guardBotDelete('write_file', { file: path.join(DATA, 'ad-bots-new.json'), content: '{}' }, ROOT)));

// ── 6. unrelated work is untouched ────────────────────────────────────────
check('rm of a non-bot file passes',
  allowed(guardBotDelete('exec_shell', { command: `rm -f ${ROOT}/server/scratch.log` }, ROOT)));
check('rm -rf of the build output passes',
  allowed(guardBotDelete('exec_shell', { command: 'rm -rf /home/ghost/haksterAi/dist' }, ROOT)));
check('reading a bot file passes',
  allowed(guardBotDelete('read_file', { path: REGISTRY }, ROOT)));
check('a normal shell command passes',
  allowed(guardBotDelete('exec_shell', { command: 'node --check server/src/index.js' }, ROOT)));

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
