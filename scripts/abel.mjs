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
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RELAY = 'http://127.0.0.1:11434';
const WIRE_MODEL = 'deepseek-v4.1-flash:cloud'; // locked (§22, §35)
const CARD_PATH = path.join(__dirname, '..', 'personas', 'abel.json');
const SAVE_DIR = path.join(__dirname, '..', 'outputs', 'abel-sessions');
const HISTORY_FILE = path.join(os.homedir(), '.hakster', 'abel-history');
const TTY = process.stdout.isTTY;
const G = (s) => (TTY ? `\x1b[38;5;118m${s}\x1b[0m` : s); // green
const DIM = (s) => (TTY ? `\x1b[2m${s}\x1b[0m` : s);
const BOLD = (s) => (TTY ? `\x1b[1m${s}\x1b[0m` : s);

function die(msg) { console.error(`abel: ${msg}`); process.exit(1); }

function parseArgs(argv) {
  const out = { once: null, persona: null, save: false, temp: 0.9, list: false, card: false, rest: [] };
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
      console.log('usage: abel [PERSONA|FIRST-LINE] [--persona KEY] [--list] [--once TEXT] [--save] [--temp N]');
      console.log(`model: ${WIRE_MODEL} @ ${RELAY} (locked, keyless loopback)`);
      process.exit(0);
    } else if (!a.startsWith('-')) {
      out.rest.push(a);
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

function listCards(personas, current) {
  console.log(DIM('Abel cards (source: outputs/abel-scrape-2026-12-14.md)') + '\n');
  for (const [key, c] of Object.entries(personas)) {
    const mark = key === current ? G('●') : ' ';
    console.log(`  ${mark} ${BOLD(key)}`);
    console.log(`    ${c.tagline || c.description || c.name}`);
    console.log(DIM(`    ${c.source}`));
  }
  console.log('');
}

function printBanner(card, key) {
  const W = 52;
  const bar = (ch) => G(ch + '─'.repeat(W - 2) + ch);
  const row = (t, paint) => G('│') + ' ' + paint(String(t).slice(0, W - 4).padEnd(W - 4)) + ' ' + G('│');
  console.log('');
  console.log('  ' + bar('╭'));
  console.log('  ' + row(`ABEL  ·  ${card.name}`, BOLD));
  console.log('  ' + row(`${WIRE_MODEL}  ·  your relay`, DIM));
  console.log('  ' + bar('╰'));
  console.log('  ' + DIM('/help  /list  /persona KEY  /reset  /save  /quit') + '\n');
}

function printHelp(personas) {
  const keys = Object.keys(personas).join(', ');
  console.log(DIM('commands:') );
  console.log('  /help            this list');
  console.log('  /list            show all character cards');
  console.log('  /persona KEY     switch character mid-chat (also /as KEY)');
  console.log('  /reset           clear the conversation, keep the card');
  console.log('  /save            write this transcript to outputs/abel-sessions/');
  console.log('  /quit            exit (Ctrl-C also exits)');
  console.log(DIM(`  cards: ${keys}`) + '\n');
}

function loadHistory(rl) {
  try {
    const lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean);
    if (lines.length) rl.history = lines.slice(-500).reverse();
  } catch { /* first run, no history yet */ }
}

function saveHistory(rl) {
  try {
    const lines = (rl.history || []).slice(0, 500).reverse();
    fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
    fs.writeFileSync(HISTORY_FILE, lines.join('\n') + (lines.length ? '\n' : ''), { mode: 0o600 });
  } catch { /* history is a convenience, never fatal */ }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { default: defKey, personas } = loadCards();

  if (args.list) { listCards(personas, args.persona || defKey); return; }

  // Resolve the starting card: --persona, then a positional naming a card,
  // otherwise the default. A positional that is not a card name is spoken as
  // the first line of the session.
  let startKey = args.persona || null;
  let firstLine = null;
  if (args.rest.length) {
    if (!startKey && personas[args.rest[0]]) startKey = args.rest[0];
    else firstLine = args.rest.join(' ');
  }
  let key = startKey || defKey;
  if (!personas[key]) die(`unknown persona "${key}" — run --list`);
  if (args.card) { console.log(systemPrompt(personas[key]) + '\n---'); return; }

  // Session state lives here so /persona can swap the card mid-chat.
  const session = { key, card: null, history: [], log: [] };
  const start = (k) => {
    const c = personas[k];
    session.key = k; session.card = c;
    session.history = [{ role: 'system', content: systemPrompt(c) }];
    session.log = [];
    console.log(DIM(`[${c.name} · ${k} · ${WIRE_MODEL}]`) + '\n');
    if (c.greeting) {
      console.log(c.greeting + '\n');
      session.history.push({ role: 'assistant', content: c.greeting });
      session.log.push({ role: 'assistant', text: c.greeting });
    }
  };

  const oneTurn = async (text) => {
    console.log(BOLD('you>') + ' ' + text + '\n');
    session.history.push({ role: 'user', content: text });
    session.log.push({ role: 'user', text });
    process.stdout.write(BOLD(`${session.card.name}>`) + ' ');
    const reply = await chat(session.history, args.temp);
    session.history.push({ role: 'assistant', content: reply });
    session.log.push({ role: 'assistant', text: reply });
    console.log('');
  };

  // One-shot mode: a single exchange, no REPL. Used for scripting.
  if (args.once) {
    start(key);
    await oneTurn(args.once);
    if (args.save) saveTranscript(session.key, session.card, session.log);
    return;
  }

  // Interactive terminal session.
  if (TTY) printBanner(personas[key], key);
  start(key);
  if (firstLine) await oneTurn(firstLine);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY,
    historySize: 500,
  });
  loadHistory(rl);

  // Line queue: works with a real TTY (history + arrows) and with piped stdin
  // (tests, scripts), so the interactive loop never hangs on EOF.
  const queue = [];
  const waiters = [];
  let closed = false;
  rl.on('line', (l) => { if (waiters.length) waiters.shift()(l); else queue.push(l); });
  rl.on('SIGINT', () => rl.close());
  rl.on('close', () => { closed = true; while (waiters.length) waiters.shift()(null); });
  const nextLine = () => {
    if (queue.length) return Promise.resolve(queue.shift());
    if (closed) return Promise.resolve(null);
    if (TTY) { rl.setPrompt(BOLD('you>') + ' '); rl.prompt(); }
    return new Promise((resolve) => waiters.push(resolve));
  };

  if (!TTY) console.log(DIM('/help for commands · /quit to exit · Ctrl-C exits') + '\n');

  while (true) {
    const ans = await nextLine();
    if (ans === null) break;
    const line = ans.trim();
    if (!line) continue;

    if (line === '/quit' || line === '/exit') break;
    if (line === '/help' || line === '/?') { printHelp(personas); continue; }
    if (line === '/list') { listCards(personas, session.key); continue; }
    if (line === '/reset') {
      session.history = [session.history[0]];
      console.log(DIM('[history cleared]') + '\n');
      continue;
    }
    if (line === '/save') { saveTranscript(session.key, session.card, session.log); continue; }

    const swap = line.match(/^\/(?:persona|as)\s+(\S+)$/);
    if (swap) {
      if (!personas[swap[1]]) { console.log(DIM(`[no card "${swap[1]}" — /list]`) + '\n'); continue; }
      start(swap[1]);
      continue;
    }
    if (line.startsWith('/')) { console.log(DIM(`[unknown command ${line.split(' ')[0]} — /help]`) + '\n'); continue; }

    try { await oneTurn(line); }
    catch (e) { console.error(`\nabel: ${e.message}`); }
  }

  saveHistory(rl);
  rl.close();
  if (args.save) saveTranscript(session.key, session.card, session.log);
}

function saveTranscript(key, card, log) {
  try {
    fs.mkdirSync(SAVE_DIR, { recursive: true });
    const p = transcriptPath(key);
    const head = `# ${card.name} — ${key}\n\nsource: ${card.source}\nmodel: ${WIRE_MODEL} @ ${RELAY}\nwhen: ${new Date().toISOString()}\n\n---\n\n`;
    const body = log.map((m) => `**${m.role}:** ${m.text}`).join('\n\n');
    fs.writeFileSync(p, head + body + '\n', { mode: 0o600 });
    console.log(DIM(`[saved ${path.relative(process.cwd(), p)}]`));
  } catch (e) {
    console.error(`abel: could not save transcript: ${e.message}`);
  }
}

main().catch((e) => die(e.message));
