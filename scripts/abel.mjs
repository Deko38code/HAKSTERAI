#!/usr/bin/env node
'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * abel.mjs — Abel in the terminal, with the CLI's real tools.
 *
 * Owner (2026-12-14): "wire our deepseek to abel" → "i want him in terminal"
 * → "he not starting when i type abel" → "fix him to use all tools not talk
 * seductive".
 *
 * Everything shared lives in cli/src/abel.js — the cards, the system prompts
 * (an `operator` prompt by default, no roleplay), the tool schemas and the
 * tool executor — so the terminal command and the TUI's /abel can never drift
 * apart (§50.2). This file is the terminal surface: it streams from the box's
 * own relay, runs whatever tools the model calls, and prints what ran.
 *
 * The model is the locked one (CLAUDE.md §22, §35): wire model
 * deepseek-v4.1-flash:cloud on the loopback relay 127.0.0.1:11434, keyless.
 * Values are literals in the shared module; a request naming any other model
 * is refused rather than silently swapped (§22.3).
 *
 *   abel                                  # interactive, operator (all tools)
 *   abel --persona yollo-rpg              # a scraped roleplay card instead
 *   abel --once "list the files in /home/ghost/haksterAi"
 *   abel --list                           # every card
 *   abel --save                           # keep the transcript
 * ════════════════════════════════════════════════════════════════════════ */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import abelModule from '../cli/src/abel.js';
import toolsModule from '../cli/tools.js';

const {
  RELAY,
  WIRE_MODEL,
  ABEL_DEFAULT,
  ABEL_CARDS,
  bareGreetingReply,
  systemPrompt,
  startSession,
  abelReply,
  setTools,
  toolSchemas,
  executeTool,
} = abelModule;

// The CLI's real tool registry, loaded natively so its guards keep their own
// __dirname (§38.1, §55.2). Abel cannot run a tool it was not given.
setTools(toolsModule);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAVE_DIR = path.join(__dirname, '..', 'outputs', 'abel-sessions');
const HISTORY_FILE = path.join(os.homedir(), '.hakster', 'abel-history');
process.env.HAKSTER_NONINTERACTIVE = '1'; // a tool must never hang on a prompt without a TTY
const MAX_ROUNDS = 20; // bounded (§64.7); the turn budget is the real guard
const TURN_BUDGET_MS = 150000; // whole-turn deadline (§64.7) — a slow turn reports instead of hanging
const TTY = process.stdout.isTTY;
const G = (s) => (TTY ? `\x1b[38;5;118m${s}\x1b[0m` : s); // green
const DIM = (s) => (TTY ? `\x1b[2m${s}\x1b[0m` : s);
const BOLD = (s) => (TTY ? `\x1b[1m${s}\x1b[0m` : s);
const CYAN = (s) => (TTY ? `\x1b[36m${s}\x1b[0m` : s);

function die(msg) { console.error(`abel: ${msg}`); process.exit(1); }

function parseArgs(argv) {
  const out = { once: null, persona: null, save: false, temp: null, list: false, card: false, rest: [] };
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
      console.log('default: operator — all tools, no roleplay. roleplay cards: see --list');
      process.exit(0);
    } else if (!a.startsWith('-')) {
      out.rest.push(a);
    }
  }
  return out;
}

/* One streamed model round against /api/chat (the endpoint that reports tool
 * calls as message.tool_calls). Text deltas print as they arrive; tool calls
 * are collected and returned for the caller to execute. */
async function chatStream(messages, temp, tools) {
  const body = { model: WIRE_MODEL, messages, temperature: temp, stream: true };
  if (tools && tools.length) body.tools = tools;
  const res = await fetch(`${RELAY}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`relay answered ${res.status}: ${text.slice(0, 300)}`);
  }
  let content = '';
  let reasoning = '';
  const toolCalls = [];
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
      if (!line) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; } // partial or keep-alive
      const m = (j && j.message) || {};
      if (m.content) { content += m.content; process.stdout.write(m.content); }
      if (m.thinking) reasoning += m.thinking;
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) toolCalls.push(...m.tool_calls);
      if (j.done) { buf = ''; }
    }
  }
  return { content, reasoning, toolCalls };
}

function summariseArgs(args) {
  if (!args || typeof args !== 'object') return '';
  try {
    const s = JSON.stringify(args);
    return s.length > 120 ? s.slice(0, 117) + '…' : s;
  } catch { return ''; }
}

function parseToolArgs(a) {
  if (a && typeof a === 'object') return a;
  if (typeof a === 'string') { try { return JSON.parse(a); } catch { return {}; } }
  return {};
}

/* One user turn with tool use: stream, run whatever the model called, feed the
 * results back, repeat until it answers in text or the round cap is reached.
 * Returns the final assistant text so the transcript can be saved. */
async function runTurn(session, text, temp, log) {
  session.history.push({ role: 'user', content: text });
  // Operator mode answers a bare greeting locally — no model call, so no
  // prompt, bundle or sampling drift can turn "Yo" into a scene. Roleplay
  // cards fall through to the model as before.
  const greeting = bareGreetingReply(text, session.card.mode);
  if (greeting) {
    process.stdout.write(BOLD(`${session.card.name}>`) + ' ' + greeting + '\n');
    session.history.push({ role: 'assistant', content: greeting });
    if (log) log.push({ role: 'assistant', text: greeting });
    return greeting;
  }
  let printedHeader = false;
  let finalText = '';
  const startedAt = Date.now();
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (Date.now() - startedAt > TURN_BUDGET_MS) {
      process.stdout.write(DIM(`\n[turn budget ${Math.round(TURN_BUDGET_MS/1000)}s reached — stopping. Narrow the task or ask for a specific path/dir.]`) + '\n');
      return finalText;
    }
    if (!printedHeader) { process.stdout.write(BOLD(`${session.card.name}>`) + ' '); printedHeader = true; }
    else process.stdout.write('\n');
    let r;
    try {
      r = await chatStream(session.history, temp, toolSchemas());
    } catch (e) {
      // A stream that produced nothing at all falls back to the blocking call,
      // so a relay that will not stream still answers instead of dying.
      r = await abelReply(session.history, { temperature: temp, tools: toolSchemas() });
      if (r.content) process.stdout.write(r.content);
    }
    if (!r.toolCalls.length) {
      finalText = r.content;
      process.stdout.write('\n');
      session.history.push({ role: 'assistant', content: r.content });
      if (log) log.push({ role: 'assistant', text: r.content });
      return finalText;
    }
    session.history.push({ role: 'assistant', content: r.content || '', tool_calls: r.toolCalls });
    for (const call of r.toolCalls) {
      const fn = (call && call.function) || {};
      const name = fn.name || '';
      const args = parseToolArgs(fn.arguments);
      process.stdout.write('\n' + CYAN(`  ⚙ ${name}(${summariseArgs(args)})`) + ' ');
      const t0 = Date.now();
      const res = await executeTool(name, args);
      const took = Date.now() - t0;
      const ok = !!(res && res.ok);
      const output = ok ? String(res.output || '') : `ERROR: ${(res && res.error) || 'tool failed'}`;
      process.stdout.write((ok ? G('ok') : DIM('failed')) + (took > 5000 ? DIM(` ${(took/1000).toFixed(1)}s`) : '') + '\n');
      session.history.push({
        role: 'tool',
        tool_call_id: call.id || `call_${round}_${name}`,
        name,
        content: output.slice(0, 8000),
      });
    }
    printedHeader = false; // next round prints a fresh header after the tools
  }
  // Rounds ran out with no closing answer: ask once with tools off so the
  // operator still gets the finding instead of silence (§10, §50.1).
  process.stdout.write(DIM(`[round cap ${MAX_ROUNDS} reached — summarising]`) + '\n');
  try {
    const r = await chatStream(session.history, temp, null);
    if (r.content) {
      process.stdout.write('\n' + r.content + '\n');
      session.history.push({ role: 'assistant', content: r.content });
      if (log) log.push({ role: 'assistant', text: r.content });
      return r.content;
    }
  } catch { /* fall through */ }
  return finalText;
}

function transcriptPath(key) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(SAVE_DIR, `abel-${key}-${stamp}.md`);
}

function listCards(current) {
  console.log(DIM('Abel cards — operator (tools) + the scraped roleplay set') + '\n');
  for (const [key, c] of Object.entries(ABEL_CARDS)) {
    const mark = key === current ? G('●') : ' ';
    console.log(`  ${mark} ${BOLD(key)}${c.mode === 'operator' ? G('  [tools]') : ''}`);
    console.log(`    ${c.tagline || c.description || c.name}`);
    console.log(DIM(`    ${c.source}`));
  }
  console.log('');
}

function printBanner(card, key) {
  const W = 60;
  const bar = (ch) => G(ch + '─'.repeat(W - 2) + ch);
  const row = (t, paint) => G('│') + ' ' + paint(String(t).slice(0, W - 4).padEnd(W - 4)) + ' ' + G('│');
  console.log('');
  console.log('  ' + bar('╭'));
  console.log('  ' + row(`ABEL  ·  ${card.name}  ·  ${key}`, BOLD));
  console.log('  ' + row(`${WIRE_MODEL}  ·  your relay  ·  ${card.mode === 'operator' ? 'all tools' : 'roleplay'}`, DIM));
  console.log('  ' + bar('╰'));
  console.log('  ' + DIM('/help  /list  /persona KEY  /reset  /save  /quit') + '\n');
}

function printHelp() {
  console.log(DIM('commands:'));
  console.log('  /help            this list');
  console.log('  /list            show all cards');
  console.log('  /persona KEY     switch card mid-chat (also /as KEY)');
  console.log('  /reset           clear the conversation, keep the card');
  console.log('  /save            write this transcript to outputs/abel-sessions/');
  console.log('  /quit            exit (Ctrl-C also exits)');
  console.log(DIM(`  cards: ${Object.keys(ABEL_CARDS).join(', ')}`) + '\n');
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

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.list) { listCards(args.persona || ABEL_DEFAULT); return; }

  // Resolve the starting card: --persona, then a positional naming a card,
  // otherwise the default (operator). A positional that is not a card name is
  // spoken as the first line of the session.
  let startKey = args.persona || null;
  let firstLine = null;
  if (args.rest.length) {
    if (!startKey && ABEL_CARDS[args.rest[0]]) startKey = args.rest[0];
    else firstLine = args.rest.join(' ');
  }
  const key = startKey || ABEL_DEFAULT;
  if (!ABEL_CARDS[key]) die(`unknown persona "${key}" — run --list`);
  if (args.card) { console.log(systemPrompt(ABEL_CARDS[key]) + '\n---'); return; }

  const temp = Number.isFinite(args.temp) ? args.temp : (ABEL_CARDS[key].mode === 'operator' ? 0.2 : 0.9);

  // Session state lives here so /persona can swap the card mid-chat.
  const session = { key, card: null, history: [], log: [] };
  const start = (k) => {
    const s = startSession(k);
    session.key = s.key; session.card = s.card;
    session.history = s.messages;
    session.log = [];
    console.log(DIM(`[${s.card.name} · ${s.key} · ${WIRE_MODEL} · ${s.mode}]`) + '\n');
    if (s.card.greeting) {
      console.log(s.card.greeting + '\n');
      session.log.push({ role: 'assistant', text: s.card.greeting });
    }
  };

  const oneTurn = async (text) => {
    console.log(BOLD('you>') + ' ' + text + '\n');
    session.log.push({ role: 'user', text });
    await runTurn(session, text, temp, session.log);
    console.log('');
  };

  // One-shot mode: a single exchange, no REPL. Used for scripting.
  if (args.once) {
    start(key);
    await oneTurn(args.once);
    if (args.save) saveTranscript(session.key, session.card, session.log);
    return;
  }

  if (TTY) printBanner(ABEL_CARDS[key], key);
  start(key);
  if (firstLine) await oneTurn(firstLine);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY,
    historySize: 500,
  });
  loadHistory(rl);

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
    if (line === '/help' || line === '/?') { printHelp(); continue; }
    if (line === '/list') { listCards(session.key); continue; }
    if (line === '/reset') {
      session.history = [session.history[0]];
      console.log(DIM('[history cleared]') + '\n');
      continue;
    }
    if (line === '/save') { saveTranscript(session.key, session.card, session.log); continue; }

    const swap = line.match(/^\/(?:persona|as)\s+(\S+)$/);
    if (swap) {
      if (!ABEL_CARDS[swap[1]]) { console.log(DIM(`[no card "${swap[1]}" — /list]`) + '\n'); continue; }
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

main().catch((e) => die(e.message));
