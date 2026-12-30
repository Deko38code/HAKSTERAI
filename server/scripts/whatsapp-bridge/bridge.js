#!/usr/bin/env node
/**
 * haksterAI — WhatsApp gateway for the ghost terminal agent.
 *
 * What it does
 * ------------
 * Bridges WhatsApp direct messages into the same agent loop the Telegram bots
 * use: POST http://127.0.0.1:<port>/api/agent/run, read the SSE stream, and
 * reply with the final turn's text. Session per contact (`wa:<jid>`), so a
 * WhatsApp thread and a web chat tab pointed at the same session id share
 * memory — the server persists both sides.
 *
 * Transport
 * ---------
 * Baileys (pinned 7.3.1) — a pure WebSocket client for WhatsApp's multi-device
 * protocol. No Chromium, no Puppeteer: this box is a 4-core/7GB Dell already
 * under memory pressure, and whatsapp-web.js needs a ~400MB browser per
 * session. Pairing uses an 8-character code entered in the phone
 * (WhatsApp → Linked Devices → Link with phone number), so nothing needs a
 * screen or a QR scan.
 *
 * Safety
 * ------
 *   • Owner-only. `WA_OWNER_JID` pins the one number allowed to talk to the
 *     agent. If it is unset, the first direct message binds it and the JID is
 *     written to <auth dir>/owner.jid (mode 600) — trust-on-first-use.
 *   • Groups, broadcast lists and status@broadcast are ignored outright.
 *   • Credentials live in ~/.hakster/whatsapp-auth (mode 700), never in the
 *     repo, never logged.
 *   • The agent API key is read from server/.env at startup and never printed.
 *   • One agent call in flight per chat; duplicate message ids are dropped.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as baileysNs from 'baileys';
import pino from 'pino';

// Baileys has shipped both `export default makeWASocket` and a named export
// across the 6.x/7.x lines; resolve whichever this install provides.
const makeWASocket = baileysNs.default ?? baileysNs.makeWASocket;
const { useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, getContentType } = baileysNs;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

const AUTH_DIR = process.env.WA_AUTH_DIR || path.join(os.homedir(), '.hakster', 'whatsapp-auth');
const OWNER_JID_FILE = path.join(AUTH_DIR, 'owner.jid');
const AGENT_URL = process.env.WA_AGENT_URL || 'http://127.0.0.1:3579';
const SESSION_PREFIX = process.env.WA_SESSION_PREFIX || 'wa';
const MAX_REPLY_CHARS = 3500;
const AGENT_TIMEOUT_MS = 10 * 60 * 1000;

const args = process.argv.slice(2);
const MODE_PAIR = args.includes('--pair');
const MODE_DOCTOR = args.includes('--doctor');
const MODE_SELFTEST = args.includes('--selftest');
const phoneArg = (() => {
  const i = args.indexOf('--phone');
  if (i >= 0 && args[i + 1]) return args[i + 1];
  return process.env.WA_PHONE || '';
})();

// Silent logger: Baileys is chatty at info level and some of it is credential-
// adjacent. Warnings and errors only, and never to stdout where a supervisor
// might ship them somewhere.
const logger = pino({ level: process.env.WA_LOG_LEVEL || 'warn' }, pino.destination(2));

// ── agent endpoint ───────────────────────────────────────────────────────────

/** Reads HAKSTER_API_KEY out of server/.env without ever echoing it. */
function loadApiKey() {
  if (process.env.HAKSTER_API_KEY) return process.env.HAKSTER_API_KEY;
  const envPath = path.join(REPO_ROOT, 'server', '.env');
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = line.match(/^\s*HAKSTER_API_KEY\s*=\s*(.+?)\s*$/);
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* fall through */ }
  return '';
}

const API_KEY = loadApiKey();

/**
 * Runs one prompt through the agent loop. Mirrors telegramBots.runAgent():
 * the stream carries narration before every tool call, so keep only the text
 * after the last tool boundary and fall back to the whole stream if the run
 * ended mid-tool.
 */
function runAgent(prompt, sessionId) {
  const body = JSON.stringify({
    provider: process.env.WA_PROVIDER || 'ollama',
    model: process.env.WA_MODEL || process.env.DEFAULT_MODEL || 'hp-1000:latest',
    messages: [{ role: 'user', content: prompt }],
    sessionId,
    thinking: false,
    approvalMode: 'full-auto',
    maxTurns: 200,
  });

  const url = new URL('/api/agent/run', AGENT_URL);
  return new Promise((resolve, reject) => {
    const all = [];
    let turn = [];
    let failure = null;

    const req = http.request({
      hostname: url.hostname,
      port: url.port || 80,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(API_KEY ? { 'x-api-key': API_KEY } : {}),
      },
      timeout: AGENT_TIMEOUT_MS,
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        let errBody = '';
        res.on('data', (c) => { errBody += c; });
        res.on('end', () => reject(new Error(`agent ${res.statusCode}: ${errBody.slice(0, 180)}`)));
        return;
      }
      const rl = readline.createInterface({ input: res });
      rl.on('line', (line) => {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw) return;
        let evt;
        try { evt = JSON.parse(raw); } catch { return; }
        if (evt.type === 'delta' && evt.content) { all.push(evt.content); turn.push(evt.content); }
        if (evt.type === 'tool_call_start' || evt.type === 'auto_nudge'
          || evt.type === 'refusal_blocked' || evt.type === 'loop_nudge') turn = [];
        if (evt.type === 'error') failure = evt.error || evt.message || 'agent error';
      });
      rl.on('close', () => {
        if (failure) return reject(new Error(failure));
        resolve(turn.join('').trim() || all.join('').trim());
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('agent request timed out')); });
    req.write(body);
    req.end();
  });
}

// ── helpers ──────────────────────────────────────────────────────────────────

const seenIds = new Set();
function isDuplicate(id) {
  if (!id) return false;
  if (seenIds.has(id)) return true;
  seenIds.add(id);
  if (seenIds.size > 500) seenIds.delete(seenIds.values().next().value);
  return false;
}

function extractText(msg) {
  const content = msg.message;
  if (!content) return '';
  const type = getContentType ? getContentType(content) : Object.keys(content)[0];
  const node = type ? content[type] : null;
  if (!node) return '';
  if (type === 'conversation') return node;
  if (node.text) return node.text;
  if (node.caption) return node.caption;
  return '';
}

function chunk(text) {
  if (text.length <= MAX_REPLY_CHARS) return [text];
  const out = [];
  let rest = text;
  while (rest.length > MAX_REPLY_CHARS) {
    let cut = rest.lastIndexOf('\n', MAX_REPLY_CHARS);
    if (cut < MAX_REPLY_CHARS * 0.5) cut = MAX_REPLY_CHARS;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

function readOwnerJid() {
  if (process.env.WA_OWNER_JID) return process.env.WA_OWNER_JID.trim();
  try { return fs.readFileSync(OWNER_JID_FILE, 'utf8').trim(); } catch { return ''; }
}

function writeOwnerJid(jid) {
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(OWNER_JID_FILE, jid + '\n', { mode: 0o600 });
    fs.chmodSync(OWNER_JID_FILE, 0o600);
  } catch (err) {
    console.error(`[wa] could not persist owner jid: ${err.message}`);
  }
}

// ── bridge ───────────────────────────────────────────────────────────────────

let sock = null;
let reconnectAttempts = 0;
let stopping = false;
const queues = new Map(); // jid → promise chain, so one chat gets ordered replies

function enqueue(jid, task) {
  const prev = queues.get(jid) || Promise.resolve();
  const next = prev.then(task, task).catch((err) => {
    console.error(`[wa] task failed for ${jid}: ${err.message}`);
  });
  queues.set(jid, next);
  return next;
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined; // fall back to the bundled protocol version
  }

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    browser: ['haksterAI', 'Chrome', '1.0.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  let pairingRequested = false;
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !state.creds.registered && !pairingRequested && !MODE_PAIR) {
      // No phone supplied: a QR is still usable by pointing the phone camera at
      // a terminal, but the documented path is the pairing code.
      console.log('[wa] pairing required — run with --pair --phone +<number> for an 8-digit code');
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      const owner = readOwnerJid();
      console.log(`[wa] connected as ${sock.user?.id || 'unknown'}`);
      console.log(`[wa] owner: ${owner || '(unbound — first direct message will bind it)'}`);
      console.log(`[wa] agent: ${AGENT_URL}/api/agent/run`);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason?.loggedOut;
      if (loggedOut) {
        console.error('[wa] session logged out — delete the device in WhatsApp, then re-pair');
        process.exitCode = 3;
        return;
      }
      if (stopping) return;
      reconnectAttempts += 1;
      const delay = Math.min(30000, 2000 * 2 ** Math.min(reconnectAttempts, 4));
      console.warn(`[wa] connection closed (code ${code ?? 'unknown'}) — reconnecting in ${delay / 1000}s`);
      setTimeout(() => { start().catch((e) => console.error(`[wa] restart failed: ${e.message}`)); }, delay);
    }
  });

  // Pairing code: must be requested after the socket exists and before it has
  // registered. Retried once if the first call lands too early.
  if (!state.creds.registered && MODE_PAIR) {
    if (!phoneArg) {
      console.error('[wa] --pair needs --phone +<countrycode><number>');
      process.exit(2);
    }
    const digits = phoneArg.replace(/[^\d]/g, '');
    const ask = async () => {
      try {
        const code = await sock.requestPairingCode(digits);
        console.log('');
        console.log('   ─────────────────────────────────────────');
        console.log(`   WhatsApp pairing code:  ${code}`);
        console.log('   ─────────────────────────────────────────');
        console.log('   Phone → WhatsApp → Settings → Linked devices');
        console.log('   → Link a device → "Link with phone number instead"');
        console.log(`   → enter ${code}`);
        console.log('');
      } catch (err) {
        console.warn(`[wa] pairing code request failed: ${err.message} — retrying in 3s`);
        setTimeout(() => ask().catch(() => {}), 3000);
      }
    };
    pairingRequested = true;
    setTimeout(() => ask().catch(() => {}), 1500);
  }

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) handleIncoming(msg);
  });
}

async function handleIncoming(msg) {
  try {
    if (!msg.message || msg.key.fromMe) return;
    const jid = msg.key.remoteJid || '';
    // Direct chats only: drop groups (@g.us), broadcast lists and status.
    if (!jid.endsWith('@s.whatsapp.net')) return;
    if (isDuplicate(msg.key.id)) return;

    const text = extractText(msg).trim();
    if (!text) return;

    let owner = readOwnerJid();
    if (!owner) {
      writeOwnerJid(jid);
      owner = jid;
      console.log(`[wa] bound owner to ${jid}`);
    }
    if (jid !== owner) {
      console.log(`[wa] ignored message from non-owner ${jid}`);
      return;
    }

    // Local commands, answered without spending a model call.
    if (text === '!ping') { await sock.sendMessage(jid, { text: 'pong — bridge is live' }); return; }
    if (text === '!help') {
      await sock.sendMessage(jid, { text: [
        'haksterAI WhatsApp gateway',
        '',
        'Send any message and it goes to the terminal agent.',
        '!ping  — bridge liveness',
        '!new   — start a fresh conversation thread',
        '!id    — show this chat id',
        '',
        'Groups are ignored; only this number is answered.',
      ].join('\n') });
      return;
    }
    if (text === '!id') { await sock.sendMessage(jid, { text: jid }); return; }
    if (text === '!new') {
      sessionSalt = Date.now().toString(36);
      await sock.sendMessage(jid, { text: 'Started a new conversation thread.' });
      return;
    }

    enqueue(jid, async () => {
      const sessionId = `${SESSION_PREFIX}:${jid}${sessionSalt ? `:${sessionSalt}` : ''}`;
      await sock.sendPresenceUpdate('composing', jid).catch(() => {});
      const typing = setInterval(() => {
        sock.sendPresenceUpdate('composing', jid).catch(() => {});
      }, 8000);

      const startedAt = Date.now();
      try {
        const answer = await runAgent(text, sessionId);
        clearInterval(typing);
        await sock.sendPresenceUpdate('paused', jid).catch(() => {});
        const body = answer || 'The agent returned an empty answer — check `pm2 logs hakster` for the run.';
        for (const part of chunk(body)) {
          await sock.sendMessage(jid, { text: part });
        }
        console.log(`[wa] answered in ${Date.now() - startedAt}ms (${body.length} chars)`);
      } catch (err) {
        clearInterval(typing);
        await sock.sendPresenceUpdate('paused', jid).catch(() => {});
        console.error(`[wa] agent error: ${err.message}`);
        await sock.sendMessage(jid, { text: `⚠️ ${err.message}` }).catch(() => {});
      }
    });
  } catch (err) {
    console.error(`[wa] inbound handling failed: ${err.message}`);
  }
}

let sessionSalt = '';

// ── entry points ────────────────────────────────────────────────────────────

async function doctor() {
  const checks = [];
  const authExists = fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
  checks.push(`auth dir: ${AUTH_DIR} ${fs.existsSync(AUTH_DIR) ? '(exists)' : '(missing)'}`);
  checks.push(`credentials: ${authExists ? 'present' : 'not paired yet'}`);
  checks.push(`owner jid: ${readOwnerJid() || '(unbound)'}`);
  checks.push(`agent url: ${AGENT_URL}/api/agent/run`);
  checks.push(`api key: ${API_KEY ? 'loaded' : 'MISSING'}`);

  const health = await new Promise((resolve) => {
    const url = new URL('/api/health', AGENT_URL);
    const req = http.get({ hostname: url.hostname, port: url.port || 80, path: url.pathname, timeout: 5000 }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => resolve(`${res.statusCode} ${d.slice(0, 80)}`));
    });
    req.on('error', (e) => resolve(`unreachable (${e.message})`));
    req.on('timeout', () => { req.destroy(); resolve('timeout'); });
  });
  checks.push(`agent health: ${health}`);
  console.log(checks.join('\n'));
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[wa] ${signal} — closing socket`);
  try { sock?.end(undefined); } catch { /* already gone */ }
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => {
  // Baileys throws from background decrypt tasks on malformed payloads; log and
  // keep the socket alive rather than taking the process down.
  console.error(`[wa] unhandled rejection: ${err?.message || err}`);
});

/** Exercises the exact runAgent() the bridge calls, without touching WhatsApp. */
async function selftest() {
  if (!API_KEY) { console.error('no API key — cannot reach the agent'); process.exit(1); }
  const startedAt = Date.now();
  const answer = await runAgent('Reply with exactly: BRIDGE OK', 'wa:selftest');
  console.log(`agent replied in ${Date.now() - startedAt}ms: ${answer.slice(0, 200) || '(empty)'}`);
}

if (MODE_SELFTEST) {
  selftest().then(() => process.exit(0)).catch((e) => { console.error(`selftest failed: ${e.message}`); process.exit(1); });
} else if (MODE_DOCTOR) {
  doctor().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });
} else {
  start().catch((err) => {
    console.error(`[wa] startup failed: ${err.message}`);
    process.exit(1);
  });
}
