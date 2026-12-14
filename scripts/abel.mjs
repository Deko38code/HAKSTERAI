#!/usr/bin/env node
'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * abel.mjs — run the scraped "Abel" character cards on OUR model.
 *
 * Owner (2026-12-14): "wire our deepseek to abel".
 *
 * The card came from the read-only scrape in
 * outputs/abel-scrape-2026-12-14.md; this script turns a card into a
 * system prompt and streams the reply from the box's own relay.
 *
 * The model is the locked one (CLAUDE.md §22, §35): wire model
 * deepseek-v4.1-flash:cloud on the loopback relay 127.0.0.1:11434, keyless.
 * The values are literals here for the same reason they are literals in
 * cli/src/models/ladder.js — no env change can move them, and a request
 * naming any other model is refused rather than silently swapped (§22.3).
 *
 * Nothing here writes to another project and nothing changes a route,
 * provider order, rate, plan or allowance. It is a local client.
 *
 *   node scripts/abel.mjs --list
 *   node scripts/abel.mjs                       # interactive, default card
 *   node scripts/abel.mjs --persona telegai     # another card
 *   node scripts/abel.mjs --once "Open the door."
 *   node scripts/abel.mjs --save                 # keep the transcript
 * ════════════════════════════════════════════════════════════════════════ */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RELAY = 'http://127.0.0.1:11434';
const WIRE_MODEL = 'deepseek-v4.1-flash:cloud'; // locked (§22, §35)
const CARD_PATH = path.join(__dirname, '..', 'personas', 'abel.json');
const SAVE_DIR = path.join(__dirname, '..', 'outputs', 'abel-sessions');

function die(msg) { console.error(`abel: ${msg}`); process.exit(1); }

function parseArgs(argv) {
  const out = { once: null, persona: null, save: false, temp: 0.9, list: false, card: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--card') out.card = true;
    else if (a === '--save') out.save = true;
    else if (a === '--persona') out.persona = argv[++i];
    else if (a === '--once') out.once = argv[++i];
    else if (a === '--temp') out.temp = Number(argv[++i]);
    else if (a === '--model') {
      const m = argv[++i];
      // The pin is stated back, never silently swapped (§22.3).
      if (m !== WIRE_MODEL) {
        die(`model is locked to ${WIRE_MODEL}; "${m}" is refused (CLAUDE.md §22)`);
      }
    } else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/abel.mjs [--list] [--persona KEY] [--once TEXT] [--save] [--temp N]');
      console.log(`model: ${WIRE_MODEL} @ ${RELAY} (locked, keyless loopback)`);
      process.exit(0);
    }
  }
  return out;
}

function loadCards() {
  const raw = fs.readFileSync(CARD_PATH, 'utf8');
  const json = JSON.parse(raw);
  return json;
}

function systemPrompt(card) {
  const lines = [];
  lines.push(`You are ${card.name}, a roleplay character. Stay in character at all times.`);
  if (card.tagline) lines.push(`Tagline: ${card.tagline}`);
  if (card.description) lines.push(`Character: ${card.description}`);
  if (card.tags && card.tags.length) lines.push(`Tags: ${card.tags.join(', ')}`);
  lines.push('');
  lines.push('Rules of play:');
  lines.push('- Write only as ' + card.name + '. Describe actions and scenery in *asterisks*, dialogue in quotes.');
  lines.push('- Speak in the character\'s voice: confident, sharp, true to the tags above. Never break character, never mention being an AI or a model.');
  lines.push('- The player is "you". Leave room for the player to act; keep replies to a few paragraphs.');
  lines.push('- Never write the player\'s actions, thoughts or dialogue for them.');
  return lines.join('\n');
}

async function chat(messages, temp) {
  const body = {
    model: WIRE_MODEL,
    messages,
    temperature: temp,
    stream: true,
  };
  const res = await fetch(`${RELAY}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    die(`relay answered ${res.status}: ${text.slice(0, 300)}`);
  }
  // SSE stream: accumulate deltas, print as they arrive.
  let full = '';
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        const d = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
        if (d) { full += d; process.stdout.write(d); }
      } catch { /* partial or keep-alive line */ }
    }
  }
  process.stdout.write('\n');
  return full;
}

function transcriptPath(key) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(SAVE_DIR, `abel-${key}-${stamp}.md`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { default: defKey, personas } = loadCards();

  if (args.list) {
    console.log('Abel cards (source: outputs/abel-scrape-2026-12-14.md)\n');
    for (const [key, c] of Object.entries(personas)) {
      console.log(`  ${key}${key === defKey ? '  (default)' : ''}`);
      console.log(`    ${c.tagline || c.description || c.name}`);
      console.log(`    ${c.source}`);
    }
    return;
  }

  const key = args.persona || defKey;
  const card = personas[key];
  if (!card) die(`unknown persona "${key}" — run --list`);

  const sys = systemPrompt(card);
  if (args.card) { console.log(sys + '\n---'); return; }

  const history = [{ role: 'system', content: sys }];
  const log = [];
  const record = (role, text) => log.push({ role, text });

  // Open with the card's own greeting, exactly as scraped.
  console.log(`\x1b[2m[${card.name} · ${key} · ${WIRE_MODEL}]\x1b[0m\n`);
  if (card.greeting) {
    console.log(card.greeting + '\n');
    history.push({ role: 'assistant', content: card.greeting });
    record('assistant', card.greeting);
  }

  const oneTurn = async (text) => {
    console.log(`\x1b[1myou>\x1b[0m ${text}\n`);
    history.push({ role: 'user', content: text });
    record('user', text);
    process.stdout.write(`\x1b[1m${card.name}>\x1b[0m `);
    const reply = await chat(history, args.temp);
    history.push({ role: 'assistant', content: reply });
    record('assistant', reply);
    console.log('');
  };

  if (args.once) {
    await oneTurn(args.once);
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = () => new Promise((resolve) => rl.question('\x1b[1myou>\x1b[0m ', resolve));
    console.log('\x1b[2m/reset  /quit  /save — Ctrl-C exits\x1b[0m\n');
    while (true) {
      const line = (await ask()).trim();
      if (!line) continue;
      if (line === '/quit' || line === '/exit') break;
      if (line === '/reset') {
        history.length = 1;
        console.log('\x1b[2m[history cleared]\x1b[0m\n');
        continue;
      }
      if (line === '/save') { saveTranscript(key, card, log); continue; }
      try { await oneTurn(line); }
      catch (e) { console.error(`\nabel: ${e.message}`); }
    }
    rl.close();
  }

  if (args.save) saveTranscript(key, card, log);
}

function saveTranscript(key, card, log) {
  try {
    fs.mkdirSync(SAVE_DIR, { recursive: true });
    const p = transcriptPath(key);
    const head = `# ${card.name} — ${key}\n\nsource: ${card.source}\nmodel: ${WIRE_MODEL} @ ${RELAY}\nwhen: ${new Date().toISOString()}\n\n---\n\n`;
    const body = log.map((m) => `**${m.role}:** ${m.text}`).join('\n\n');
    fs.writeFileSync(p, head + body + '\n', { mode: 0o600 });
    console.log(`\x1b[2m[saved ${path.relative(process.cwd(), p)}]\x1b[0m`);
  } catch (e) {
    console.error(`abel: could not save transcript: ${e.message}`);
  }
}

main().catch((e) => die(e.message));
