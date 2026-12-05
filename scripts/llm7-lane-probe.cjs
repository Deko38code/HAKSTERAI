#!/usr/bin/env node
/**
 * Prove one LLM7 lane with a single real round-trip (CLAUDE.md §46.4).
 *
 * A provider listed in the ladder is only a fallback once its own endpoint has
 * answered a real call. This probe makes exactly one chat completion, from the
 * key in the server's env file, and reports what came back.
 *
 * The key is read in-process and never printed, logged or put in argv (§9, §23, §31).
 *
 * Usage:
 *   node scripts/llm7-lane-probe.cjs                 # lane 6 (LLM7_6_API_KEY)
 *   node scripts/llm7-lane-probe.cjs --lane 1        # LLM7_API_KEY
 *   node scripts/llm7-lane-probe.cjs --var NAME      # explicit env-var name
 *   node scripts/llm7-lane-probe.cjs --model ID      # override the model id
 *
 * Exit: 0 proven · 3 key not set · 4 call failed · 2 usage error
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_ENV = path.join(__dirname, '..', 'server', '.env');
const BASE = 'https://api.llm7.io/v1';
const MODEL = 'deepseek-v4-flash';

function parseArgs(argv) {
  const out = { lane: '6', varName: null, envFile: DEFAULT_ENV, model: MODEL };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lane') out.lane = String(argv[++i] || '');
    else if (a === '--var') out.varName = argv[++i] || '';
    else if (a === '--env') out.envFile = argv[++i] || '';
    else if (a === '--model') out.model = argv[++i] || MODEL;
    else {
      console.error('usage: llm7-lane-probe.cjs [--lane N] [--var NAME] [--env PATH] [--model ID]');
      process.exit(2);
    }
  }
  return out;
}

/** Read one NAME=value out of an env file. Returns null when absent. No value ever leaves this function. */
function readEnvValue(file, name) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { error: `cannot read ${file}: ${e.code || e.message}` };
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let key = line.slice(0, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    if (key !== name) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    return { value: val };
  }
  return { value: null };
}

async function main() {
  const args = parseArgs(process.argv);
  const varName = args.varName || (args.lane === '1' ? 'LLM7_API_KEY' : `LLM7_${args.lane}_API_KEY`);
  const laneId = args.varName ? '(explicit)' : `llm7-${args.lane}`;

  const got = readEnvValue(args.envFile, varName);
  if (got.error) {
    console.error(`✗ ${varName}: ${got.error}`);
    process.exit(3);
  }
  if (!got.value) {
    console.log(`• ${varName} is not set in ${path.basename(path.dirname(args.envFile))}/.env`);
    console.log('  nothing was called — add it with:');
    console.log(`  printf '%s' "\$VALUE" | /home/ghost/bin/secret-add ${varName} --file ${args.envFile} --stdin`);
    process.exit(3);
  }

  const target = `${BASE}/chat/completions`;
  const started = Date.now();
  let res, body, text;
  try {
    res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${got.value}` },
      body: JSON.stringify({
        model: args.model,
        max_tokens: 24,
        temperature: 0,
        messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
      }),
      signal: AbortSignal.timeout(30000),
    });
    text = await res.text();
    try { body = JSON.parse(text); } catch { body = null; }
  } catch (e) {
    console.log(`✗ ${laneId} ${varName}: call failed after ${Date.now() - started} ms — ${e.name}: ${e.message}`);
    process.exit(4);
  }
  const ms = Date.now() - started;

  if (!res.ok) {
    const msg = (body && (body.error?.message || body.error || body.message)) || text.slice(0, 200);
    console.log(`✗ ${laneId} ${varName}: HTTP ${res.status} in ${ms} ms — ${String(msg).replace(/\s+/g, ' ').slice(0, 200)}`);
    if (res.status === 400 && /model .*unavailable/i.test(String(msg))) {
      console.log(`  the id "${args.model}" is not served right now — retry with --model <id> from GET ${BASE}/models`);
    }
    process.exit(4);
  }

  const choice = body && body.choices && body.choices[0];
  const content = choice && (choice.message?.content ?? choice.text);
  if (!content) {
    console.log(`✗ ${laneId} ${varName}: HTTP ${res.status} answered with no content in ${ms} ms`);
    process.exit(4);
  }

  const u = (body && body.usage) || {};
  console.log(`✓ ${laneId} ${varName}: HTTP ${res.status} in ${ms} ms`);
  console.log(`  model ${body.model || args.model} · reply ${JSON.stringify(String(content).trim().slice(0, 60))}`);
  if (u.total_tokens != null) {
    console.log(`  tokens in ${u.prompt_tokens ?? '?'} · out ${u.completion_tokens ?? '?'} · total ${u.total_tokens}`);
  }
  console.log(`  → one real round-trip answered: the lane may now be added to WATERFALL_ORDER (§46.4)`);
  process.exit(0);
}

main().catch((e) => {
  console.error(`✗ probe error: ${e && e.message}`);
  process.exit(4);
});
