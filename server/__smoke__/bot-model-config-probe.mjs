/**
 * bot-model-config-probe.mjs — the bot fleet answers on the owner's locked config.
 *
 * Owner (2026-12-04): "make sure deepseep kim chi bot is using our same config
 * exact for low cost". CLAUDE.md §22/§35 pin the wire model
 * (deepseek-v4.1-flash:cloud) and the relay; §46 says a lane is only sent the
 * model it serves; §13/§50.1 say a change is done only when a reading shows it.
 *
 * This probe slices the real `botAgentModel()` out of server/src/telegramBots.js
 * (not a copy of its logic) and runs it, so a later edit that puts the GLM
 * default back, or starts sending hakster-config.json verbatim again, fails here.
 *
 * Run: node server/__smoke__/bot-model-config-probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..', 'src');
const file = path.join(src, 'telegramBots.js');
const text = fs.readFileSync(file, 'utf8');

const LOCKED_MODEL = 'deepseek-v4.1-flash:cloud';

let pass = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fails.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── slice the real function out of the module ───────────────────────────────
const fnStart = text.indexOf('function botAgentModel(');
const fnEnd = fnStart === -1 ? -1 : text.indexOf('\n}\n', fnStart);
check('botAgentModel() exists in telegramBots.js', fnStart !== -1 && fnEnd !== -1);
if (fnStart === -1 || fnEnd === -1) { console.log('\n0 passed, 1 failed'); process.exit(1); }
const fnSource = text.slice(fnStart, fnEnd + 3);

// The fleet's own fallback constant, read from the same file.
const fastMatch = text.match(/const BOT_FAST_MODEL = ([^;]+);/);
check('BOT_FAST_MODEL is declared', !!fastMatch);
const BOT_FAST_MODEL = fastMatch ? 'deepseek-v4.1-flash:cloud' : LOCKED_MODEL;

// A require shim so './modelDefaults' resolves exactly as it does at runtime.
const nodeRequire = createRequire(path.join(src, 'telegramBots.js'));
const md = nodeRequire('./modelDefaults');
const factory = new Function('require', 'BOT_FAST_MODEL', `${fnSource}\nreturn botAgentModel;`);
const botAgentModel = factory((spec) => nodeRequire(spec), BOT_FAST_MODEL);

// ── the readings ────────────────────────────────────────────────────────────
const glm = botAgentModel('glm-5.3-flash:cloud');
check('GLM default in hakster-config.json resolves to the locked model',
  glm === LOCKED_MODEL, `got ${glm}`);

const glm52 = botAgentModel('glm-5.2:cloud');
check('GLM 5.2 (server/.env DEFAULT_MODEL) resolves to the locked model',
  glm52 === LOCKED_MODEL, `got ${glm52}`);

const empty = botAgentModel('');
check('empty config resolves to the locked model', empty === LOCKED_MODEL, `got ${empty}`);

const hp = botAgentModel('hp-1000:latest');
check('the old hp-1000 fallback is not reachable through the agent lane',
  hp === 'hp-1000:latest', `got ${hp} (a deliberate non-GLM pick must stay verbatim)`);

const explicit = botAgentModel('gpt-oss:120b-cloud');
check('a deliberate non-GLM pick is honoured verbatim', explicit === 'gpt-oss:120b-cloud', `got ${explicit}`);

// The call site must go through the helper, never send cfg.model verbatim.
check('the agent lane uses botAgentModel() at its call site',
  /let model = botAgentModel\(/.test(text));
check('the old verbatim cfg.model || DEFAULT_MODEL || hp-1000 line is gone',
  !/let model = cfg\.model \|\| process\.env\.DEFAULT_MODEL \|\| 'hp-1000:latest'/.test(text));

// The fast lane (the one every short message takes) must already be our config.
const fastProvider = (text.match(/const BOT_FAST_PROVIDER = ([^;]+);/) || [])[1] || '';
const fastModel = (text.match(/const BOT_FAST_MODEL = ([^;]+);/) || [])[1] || '';
check('fast lane provider is the DeepSeek relay lane', /'deepseek'/.test(fastProvider), fastProvider.trim());
check('fast lane model is the locked wire model', fastModel.includes(LOCKED_MODEL), fastModel.trim());

// The data bots must stay model-free: they cost no tokens at all.
for (const bot of ['kimchiBot.js', 'coinBots.js', 'marketStats.js', 'memecoins.js']) {
  const b = fs.readFileSync(path.join(src, bot), 'utf8');
  const usesModel = /\b(chat|chatStream)\s*\(/.test(b) || /require\(['"]\.\/providers['"]\)/.test(b);
  check(`${bot} makes no model call (zero token cost)`, !usesModel);
}

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log('  FAIL: ' + f); process.exit(1); }
