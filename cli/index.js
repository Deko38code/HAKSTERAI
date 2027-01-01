#!/usr/bin/env node
'use strict';
// Avoid Node's "NO_COLOR ignored due to FORCE_COLOR" warning leaking into the TUI/alt-screen.
if (process.env.NO_COLOR && process.env.FORCE_COLOR) { delete process.env.NO_COLOR; }

// ════════════════════════════════════════════════════════════════════════
// haksterAi CLI — index.js
// Wires in providers.js, tools.js, memory.js, ui.js modules
// Preserves all commander.js commands and SSE streaming
// Adds: offline fallback, slash commands, memory auto-save,
//       token bar, markdown rendering, agent team support
// ════════════════════════════════════════════════════════════════════════

const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const { haksterDir, homeDir: resolveHomeRoot } = require('./src/home-dir');
const hostSnapshot = require('./src/host-snapshot');

// Windows sets USERPROFILE, not HOME. providers.js, tools.js and memory.js read
// process.env.HOME when they load (a few lines below), so on a default Windows
// install every path they own resolved to C:\home\ghost — a directory that does
// not exist. Pin the home root once, here, from home-dir.js (which honours
// HAKSTER_HOME, %USERPROFILE% and the system drive), so every module and every
// child process agrees on it. Owner, 2026-11-26: "windows flow … we need to ace
// this" (§16: this is the shipped CLI's own path, never another project's).
if (!process.env.HOME || process.env.HAKSTER_HOME) process.env.HOME = resolveHomeRoot();

// Keys and passwords stored on this box by the CLI's vault (/vault) or
// `~/bin/secret-add` live in ~/.secrets.env, and a lane reads them from
// process.env. Load them once, here, before anything resolves a key. The file
// is the fallback, not the authority: a variable already set in this shell is
// never overwritten. The loader returns counts and names only — no value is
// ever printed, logged or put in argv (§9, §23, §31).
try {
  require('./src/secret-env').loadSecretsIntoEnv();
} catch { /* no secrets file yet, or unreadable — run with the shell's own env */ }
const os = require('os');
const http = require('http');
const https = require('https');

// License check — must pass before anything else runs. The module ships inside
// this package (src/license.js) so a standalone install — /install.sh, the
// Windows installer, `npm install -g hakster-cli` — works; a git checkout uses
// the same shipped copy, and cli/ui/__tests__/license-copy.test.mjs fails if it
// ever drifts from server/src/license.js. The monorepo path stays as a fallback
// for a tree that predates the copy (owner, 2026-11-25: "make sure its solid").
let checkLicense;
try {
  ({ checkLicense } = require('./src/license'));
} catch (_) {
  ({ checkLicense } = require('../server/src/license'));
}
async function _haksterLicenseGate() {
  const lic = await checkLicense(false); // paid plans only; owner agent entrypoint is separate
  if (!lic.valid) {
    console.error('\n' + lic.message + '\n');
    process.exit(1);
  }
  if (!lic.message) return;
  // The start card (cli/logo.js) already names the account and its plan
  // (owner, 2026-11-26), so a plain "Signed in — X plan." would print the same
  // fact twice. Say it only when it adds something: a plan the card did not
  // have, an account just verified, a grace period or a trial.
  const signedIn = /^✅ Signed in — .+ plan\.$/.test(String(lic.message));
  if (signedIn) {
    const shown = String(introPlan() || '').toLowerCase();
    const fresh = String(lic.plan || '').toLowerCase();
    if (!introShown() || shown !== fresh) printAccountBand(lic.plan, lic.email);
    return;
  }
  console.log(lic.message + '\n');
}
// Setup/help commands stay available so a paid customer can add their API key.
// Every agent, chat, and model operation still requires an active paid plan.
const _rawArgs = process.argv.slice(2);
const _firstCommand = _rawArgs.find((arg) => !arg.startsWith('-')) || '';
// Signing in and out, and asking who you are, must work before a license is
// held — that is the whole point of them (owner, 2026-11-23).
const _setupOnlyCommand = ['init', 'config', 'help', 'login', 'logout', 'whoami', 'doctor'].includes(_firstCommand);
const _helpOrVersion = _rawArgs.includes('--help') || _rawArgs.includes('-h') || _rawArgs.includes('--version') || _rawArgs.includes('-V');
const _skipLicenseGate = _helpOrVersion || _setupOnlyCommand;

const pkg = require('./package.json');
const { showIntro, introShown, introPlan, printAccountBand, C: logoC } = require('./logo');

// ── Grid helpers ───────────────────────────────────────────────────────
function _avg(arr) {
  if (!arr.length) return 0;
  return Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
}
function _fmtMs(ms) {
  if (ms < 1000) return ms + 'ms';
  const s = (ms / 1000).toFixed(1);
  return s + 's';
}

// ── New module imports ──────────────────────────────────────────────────
const providers = require('./providers');
const tools = require('./tools');
const mem = require('./memory');
const ui = require('./ui');

// Use providers.C for new code (richer color set); logo.C for existing intro
const C = providers.C;

// ── Auto-learn module (non-blocking) ─────────────────────────────────────
// Reaches into the monorepo's server/ package for the shared autolearn engine.
// That path only exists in a git checkout — an `npm install -g hakster-cli`
// install has no server/ sibling, so this must never throw at require() time
// or it takes the entire CLI down before a single command can run.
let autolearn;
try {
  autolearn = require('../server/src/agent/autolearn');
} catch (_) {
  autolearn = { autoInit() { return ''; } };
}

// Show intro on normal CLI launches; UI/TUI render their own full-screen startup.
// `--version` / `--help` answer and exit at once, which would cut the staggered
// reveal short, so they get the whole card in one write (§10, §50.1).
const _isTerminalUi = process.argv.some((arg) => arg === 'ui' || arg === 'tui');
if (!_isTerminalUi && process.env.HAKSTER_SUPPRESS_INTRO !== '1') {
  showIntro(pkg.version, { instant: _helpOrVersion });
}

// ── Auto-learn: eager init on startup (non-blocking, caches for later) ──
let _startupSteering = '';
try {
  const r = autolearn.autoInit(process.cwd());
  if (r && typeof r === 'string') _startupSteering = r;
} catch (e) { /* non-blocking */ }

// ── Config ───────────────────────────────────────────────────────────────
const CONFIG_DIR = haksterDir();
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(CONFIG_DIR, 0o700); } catch {}
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
  console.log(`Config saved to ${CONFIG_FILE}`);
}

function getConfig() {
  const cfg = loadConfig();
  if (!cfg.server) {
    console.error('No server configured. Run: hakster config set server http://your-server:3579');
    process.exit(1);
  }
  return cfg;
}

// ── CLI conversation history persistence (survives restart) ─────────────
const HISTORY_FILE = path.join(CONFIG_DIR, 'cli-history.json');
const HISTORY_MAX_MESSAGES = 200;

function loadHistory() {
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(data && data.messages)) {
      return data.messages
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .slice(-HISTORY_MAX_MESSAGES);
    }
  } catch {}
  return [];
}

function saveHistory(history) {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const msgs = (history || [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-HISTORY_MAX_MESSAGES);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify({ savedAt: Date.now(), messages: msgs }, null, 2));
  } catch {}
}

function clearHistory() {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(HISTORY_FILE, JSON.stringify({ savedAt: Date.now(), messages: [] }, null, 2));
  } catch {}
}


// ── Danger password helper ───────────────────────────────────────────────
function getDangerPassword() {
  // Primary source: environment variable (HAKSTER_DANGER_PASSWORD)
  if (process.env.HAKSTER_DANGER_PASSWORD) return process.env.HAKSTER_DANGER_PASSWORD;
  // Fallback: config file property "dangerPassword"
  try {
    const cfg = loadConfig();
    if (cfg && typeof cfg.dangerPassword === 'string') return cfg.dangerPassword;
  } catch {}
  return null;
}

// ── Default AI provider + model (config first, env override, sensible fallback) ──
const _cfgDefaults = (() => { try { return loadConfig(); } catch { return {}; } })();
// Sign-in for the TUIs: both renderers authenticate their /api calls with
// HAKSTER_API_KEY. `hakster init` stores the key in config.json; put it in the
// environment here so a bare `hakster` works signed-in without exporting it
// by hand. The value is never printed, logged or placed in argv (§23).
if (!process.env.HAKSTER_API_KEY && _cfgDefaults && _cfgDefaults.apiKey) {
  process.env.HAKSTER_API_KEY = _cfgDefaults.apiKey;
}
// The server both TUIs talk to. `hakster config set server <url>` (and the
// installers) write it to config.json, but the TUI bundles resolve their API
// base from HAKSTER_API_URL and fall back to a loopback default that only works
// on a box running the server itself. Owner, 2026-11-26, Surface Pro: "saying
// fetch failed and only shows input bar" — the install had written
// `server: https://haksterai.com`, and the TUI still dialled 127.0.0.1:3579
// where nothing listens, so every panel fetch failed and only the input bar
// survived. Derived here, once, so both renderers and the Bun/Node lanes
// inherit one target. An explicit env var still wins, and a config with no
// `server` leaves the old defaults exactly as they were.
const _CFG_SERVER = String((_cfgDefaults && _cfgDefaults.server) || process.env.HAKSTER_SERVER || '').replace(/\/+$/, '');
if (_CFG_SERVER) {
  if (!process.env.HAKSTER_API_URL) process.env.HAKSTER_API_URL = _CFG_SERVER;
  if (!process.env.HAKSTER_URL) {
    // ws(s)://…/ws — the http default on the same host and path, so the
    // socket and the API can never point at two different servers.
    const ws = _CFG_SERVER.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws'));
    process.env.HAKSTER_URL = `${ws}/ws`;
  }
}
const DEFAULT_AI_PROVIDER = process.env.HAKSTER_PROVIDER || process.env.DEFAULT_PROVIDER || _cfgDefaults.provider || 'ollama';
// Start on the owner's Claude DeepSeek config (Ollama "claude" integration),
// not a GLM default — owner, 2026-11-16. HAKSTER_MODEL still wins; /model still
// switches at runtime.
const DEFAULT_MODEL = (() => {
  try {
    return require('../server/src/modelDefaults').resolveStartupModel(_cfgDefaults.model || '').model;
  } catch (_) {
    const envModel = process.env.HAKSTER_MODEL || process.env.OLLAMA_MODEL || process.env.DEFAULT_MODEL || '';
    return /^glm/i.test(envModel) ? 'deepseek-v4.1-flash:cloud' : (envModel || _cfgDefaults.model || 'deepseek-v4.1-flash:cloud');
  }
})();

// ── HTTP helper (preserved with timeoutMs support) ───────────────────────
// The server's 2026-10-08 platform-wide auth sweep 401s every /api/* request
// that carries no API key, so attach the service key (HAKSTER_API_KEY) to
// haksterAi's own /api/* calls. Other local services — Ollama :11434,
// Phantom :4000, claude-proxy :8082, miniforge :5555 — must never receive it.
const _NON_HAKSTER_PORTS = new Set(['11434', '4000', '8082', '5555']);
function _isHaksterApi(url) {
  if (!process.env.HAKSTER_API_KEY) return false;
  try {
    const u = new URL(url);
    if (!u.pathname.startsWith('/api/')) return false;
    if (_NON_HAKSTER_PORTS.has(u.port)) return false;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.port === '3579') return true;
    // A remote install (Windows, 2026-11-26) answers on its configured origin.
    // That is our own API too, so the key has to ride along or every call is
    // refused as anonymous. Only the exact origin from config.json qualifies —
    // never "any non-loopback host".
    return !!_CFG_SERVER && u.origin === new URL(_CFG_SERVER).origin;
  } catch {
    return false;
  }
}

// Short conversational messages skip the agent tool loop: no recall_memory,
// no THINK/ACT/OBSERVE turns — one streamed answer, ~1-2s instead of 5-7s.
function _looksConversational(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 40) return false;
  if (/[\/`$]/.test(t)) return false; // commands, paths, code
  const action = /\b(create|write|edit|fix|run|build|deploy|install|check|scan|search|find|open|list|add|remove|delete|update|restart|kill|git|patch|refactor|test)\b/i;
  return !action.test(t);
}

function fetchUrl(url, { method = 'GET', headers = {}, body = null, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    // Always identify the CLI to our own API, whichever key was supplied, so the
    // CLI/API entitlement gate sees it.
    const reqHeaders = _isHaksterApi(url)
      ? {
          ...headers,
          ...(headers['x-api-key'] ? {} : { 'x-api-key': process.env.HAKSTER_API_KEY }),
          'x-hakster-client': 'cli',
        }
      : headers;
    const req = lib.request(url, { method, headers: reqHeaders }, (res) => {
      if (res.statusCode >= 400) {
        let errBody = '';
        res.on('data', (d) => (errBody += d));
        res.on('end', () => reject(new Error(`${res.statusCode} ${errBody || res.statusMessage}`)));
        return;
      }
      res.setTimeout(0);
      resolve(res);
    });
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        req.destroy(new Error(`Connection timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    req.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    req.on('response', () => { if (timer) clearTimeout(timer); });
    if (body) req.write(body);
    req.end();
  });
}

async function fetchJson(url, opts) {
  const res = await fetchUrl(url, opts);
  let data = '';
  for await (const chunk of res) data += chunk;
  return JSON.parse(data);
}

async function saveServerMemory(server, apiKey, { category = 'general', key, value, source = 'cli', confidence = 0.9 }) {
  if (!server || !key || !value) return false;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  try {
    await fetchJson(`${server}/api/agent/memory`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ category, key, value, source, confidence }),
      timeoutMs: 5000,
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function syncLocalMemoryToServer(server, apiKey) {
  if (!server) return { attempted: 0, saved: 0 };
  const local = mem.loadMemory();
  const notes = mem.memGetNotes(local).slice(0, 200);
  let saved = 0;
  for (let i = 0; i < notes.length; i++) {
    const value = String(notes[i] || '').trim();
    if (!value) continue;
    const ok = await saveServerMemory(server, apiKey, {
      category: 'context',
      key: `cli_note_${i}_${Buffer.from(value).toString('base64url').slice(0, 18)}`,
      value,
      source: 'cli-import',
      confidence: 0.85,
    });
    if (ok) saved++;
  }
  return { attempted: notes.length, saved };
}

const KNOWN_AGENT_CWDS = [
  {
    cwd: '/home/ghost/cine-vault-live',
    patterns: [
      /\bcine\s*-?\s*vault\b/i,
      /\bcinevault\b/i,
      /\blive channels?\b/i,
      /\bside panel\b/i,
      /\bstalker\b/i,
      /\biptv\b/i,
      /\bmovie server\b/i,
    ],
  },
  {
    cwd: '/home/ghost/haksterAi',
    patterns: [
      /\bhakster\s*ai\b/i,
      /\bhaksterai\b/i,
      /\btool loop\b/i,
      /\bcli tools?\b/i,
      /\bagent loop\b/i,
      /\bsearch_files\b/i,
      /\bglob_search\b/i,
    ],
  },
];

const SSE_IDLE_TIMEOUT_MS = Math.max(30000, parseInt(process.env.HAKSTER_CLI_SSE_IDLE_MS || '90000', 10) || 90000);

function makeSseIdleWatchdog(stream, onIdle) {
  let timer = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      try { onIdle(); } catch (_) {}
      try { stream.destroy(new Error(`SSE idle timeout after ${SSE_IDLE_TIMEOUT_MS}ms`)); } catch (_) {}
    }, SSE_IDLE_TIMEOUT_MS);
  };
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  arm();
  return { arm, stop };
}

function inferAgentCwd(text) {
  const input = String(text || '');
  for (const project of KNOWN_AGENT_CWDS) {
    if (project.patterns.some((rx) => rx.test(input)) && fs.existsSync(project.cwd)) {
      return project.cwd;
    }
  }
  const cwd = process.cwd();
  if (cwd && cwd.startsWith('/home/ghost/') && fs.existsSync(cwd)) return cwd;
  return null;
}

// ════════════════════════════════════════════════════════════════════════
// ── OFFLINE MODE — LLM call via direct provider API ──────────────────────
// ════════════════════════════════════════════════════════════════════════

let _offlineMode = false;
let _offlineProvider = null;

async function offlineLLMCall(messages, opts = {}) {
  if (!_offlineProvider) {
    _offlineProvider = await providers.ensureProviderAvailable({ autoStart: true });
  }
  if (!_offlineProvider) {
    throw new Error('No AI provider available for offline mode');
  }

  const prov = _offlineProvider;
  const model = opts.model || prov.model || 'default';
  const url = prov.url;
  const headers = { 'Content-Type': 'application/json' };
  if (prov.apiKey && prov.apiKey !== 'free') {
    headers['Authorization'] = `Bearer ${prov.apiKey}`;
  }

  // Build OpenAI-compatible request body
  const reqBody = JSON.stringify({
    model,
    messages,
    stream: false,
    max_tokens: opts.maxTokens || 4096,
    temperature: opts.temperature || 0.7,
  });

  const res = await fetchUrl(url, {
    method: 'POST',
    headers,
    body: reqBody,
    timeoutMs: 60000,
  });

  let data = '';
  for await (const chunk of res) data += chunk;
  const parsed = JSON.parse(data);

  // Extract content from OpenAI-compatible response
  if (parsed.choices && parsed.choices[0]) {
    // GLM-5.2 puts reasoning in message.reasoning, content in message.content
    // If content is empty but reasoning exists, fall back to reasoning (so the
    // offline loop at least gets text to parse/display instead of hanging).
    return parsed.choices[0].message?.content
      || parsed.choices[0].message?.reasoning
      || parsed.choices[0].message?.thinking
      || '';
  }
  // Anthropic-style response
  if (parsed.content && parsed.content[0]) {
    return parsed.content[0].text || '';
  }
  // Gemini-style response
  if (parsed.candidates && parsed.candidates[0]) {
    return parsed.candidates[0].content?.parts?.[0]?.text || '';
  }
  return JSON.stringify(parsed).slice(0, 500);
}

// ── Offline agent loop — parse tools, execute locally, feed back, repeat ─
async function offlineAgentLoop(history, sysPrompt, opts = {}) {
  const maxRounds = opts.maxRounds || 30;
  const trustCfg = mem.loadTrust();
  const readline = require('readline');

  let round = 0;
  let fullResponse = '';
  // ── HakTerm thinking spinner for the offline/local loop ──
  // The online path streams into a spinner; offline mode used to sit silent
  // through every provider call and tool run. Start one per phase and stop it
  // before writing text so the line never fights the answer.
  let spin = null;
  const spinStop = () => { if (spin) { try { spin.stop(); } catch {} spin = null; } };
  const spinStart = (ph) => { try { spinStop(); spin = ui.thinkingAnimation('offline', ph); } catch { spin = null; } };
  // ── BUG FIX: Loop-detection state (was completely missing) ──
  // The offline agent loop had no loop detection at all — the model could
  // call the same tools with the same args repeatedly for 30 rounds.
  let recentToolCalls = [];   // last N tool call signatures for dupe detection
  let noProgressCount = 0;    // consecutive rounds with no meaningful text output
  let lastResponsePrefix = '';// for exact-repeat detection
  const DUPE_CALL_LIMIT = 3;
  const DUPE_CALL_WINDOW = 8;
  const NO_PROGRESS_LIMIT = 5;
  const REPEAT_LIMIT = 3;
  let repeatCount = 0;

  while (round < maxRounds) {
    round++;
    const messages = [
      { role: 'system', content: sysPrompt },
      ...history,
    ];

    spinStart('THINK');
    let aiResponse;
    try {
      aiResponse = await offlineLLMCall(messages, { maxTokens: 4096 });
    } finally {
      spinStop();
    }
    const parsed = tools.parseTools(aiResponse);
    const cleanedText = tools.stripTools(aiResponse);

    if (cleanedText.trim()) {
      process.stdout.write(cleanedText);
      fullResponse += cleanedText;
      noProgressCount = 0;
    } else {
      noProgressCount++;
    }

    // ── Exact-repeat detection ──
    const responsePrefix = cleanedText.substring(0, 80).toLowerCase().trim();
    if (responsePrefix && responsePrefix === lastResponsePrefix) {
      repeatCount++;
      if (repeatCount >= REPEAT_LIMIT) {
        console.log(`\n${C.yellow}  ⚠ Offline loop detected: repeated response ${repeatCount}x. Breaking.${C.reset}`);
        break;
      }
    } else {
      repeatCount = 0;
    }
    lastResponsePrefix = responsePrefix;

    // ── No-progress detection ──
    if (noProgressCount >= NO_PROGRESS_LIMIT) {
      console.log(`\n${C.yellow}  ⚠ Offline loop detected: ${noProgressCount} rounds with no output. Breaking.${C.reset}`);
      break;
    }

    if (parsed.length === 0) {
      // No more tools — we're done
      break;
    }

    // ── Duplicate tool-call detection ──
    let duplicateLoop = false;
    for (const t of parsed) {
      const callSig = `${t.name}:${JSON.stringify(t.args || {}).substring(0, 100)}`;
      recentToolCalls.push(callSig);
      if (recentToolCalls.length > DUPE_CALL_WINDOW) recentToolCalls.shift();
      const dupes = recentToolCalls.filter(c => c === callSig).length;
      if (dupes >= DUPE_CALL_LIMIT) {
        console.log(`\n${C.yellow}  ⚠ Offline loop detected: tool ${t.name} called ${dupes}x with same args. Breaking.${C.reset}`);
        duplicateLoop = true;
        break;
      }
    }
    if (duplicateLoop) break;

    // Execute tools locally
    console.log(`\n${C.gray}  [offline] executing ${parsed.length} tool(s)...${C.reset}`);
    // ── Plan grid: render when hak_plan fires in offline mode ────────────
    for (const t of parsed) {
      if (t.name === 'plan' && Array.isArray(t.args && t.args.steps)) {
        const offlinePlanState = { steps: t.args.steps.map(s => ({ text: s, done: false })) };
        ui.printScriptGrid(offlinePlanState.steps, null);
      }
    }
    spinStart('ACT');
    let toolRun;
    try {
      toolRun = await tools.execTools(parsed, trustCfg, null);
    } finally {
      spinStop();
    }
    const { results } = toolRun;

    // Feed tool results back into history
    let toolFeedback = '';
    for (let i = 0; i < parsed.length; i++) {
      const t = parsed[i];
      const result = results[i] || '(no output)';
      toolFeedback += `\n[Tool: ${t.name}] Result:\n${result}\n`;
    }

    history.push({ role: 'assistant', content: aiResponse });
    history.push({ role: 'user', content: `Tool execution results:\n${toolFeedback}\nContinue based on these results.` });
  }

  return fullResponse;
}

// ════════════════════════════════════════════════════════════════════════
// ── Commands ─────────────────────────────────────────────────────────────
// ════════════════════════════════════════════════════════════════════════

// Update on launch: a package staged by an earlier session is swapped in here,
// before any command runs, so the session that starts now is the new CLI
// (updater.js). Only a verified stage is used and never a source checkout;
// failures are silent — a broken update must not stop the CLI from opening.
let _updateApplied = null;
try {
  // This file lives in cli/, so __dirname is the CLI directory the updater
  // checks and updates — and the TUI it spawns inherits the same value.
  process.env.HAKSTER_CLI_DIR = process.env.HAKSTER_CLI_DIR || __dirname;
  // An interactive TUI start applies the stage in tui-entry.mjs before the
  // bundle is imported (auto since 2026-11-26: "need ours auto like claude
  // does"); applying here too would consume it twice.
  const interactiveTui = _isTerminalUi && process.stdin.isTTY && process.stdout.isTTY;
  _updateApplied = interactiveTui ? null : require('./src/updater').applyPending();
} catch (_) {
  _updateApplied = null;
}
if (_updateApplied && _updateApplied.applied) {
  console.log(`${C.green}✓ CLI updated to v${_updateApplied.version}${C.reset} ${C.gray}(was v${_updateApplied.from}; previous files kept in ${_updateApplied.backupDir})${C.reset}`);
}

const program = new Command();

program
  .name('hakster')
  .description('HAKSTER-AI CLI — manage files, sessions, and agent interactions from the terminal')
  .version(pkg.version);

// ── Every start puts this box in the admin, under the account it signs in as ──
// The admin's device list only ever heard from the web client, so a CLI box was
// invisible there on any plan (owner, 2026-11-26: "make sure you add my box in
// admin to my enterprise plan owner"). Fire-and-forget and bounded: the CLI
// starts exactly as before, an offline or unsigned machine registers nothing,
// and the key travels in a header only, never in output or argv (§23, §31).
program.hook('preAction', () => {
  try {
    const cfg = loadConfig();
    if (!cfg.server || !cfg.apiKey) return;
    const { registerMachine } = require('./src/machine-registry');
    registerMachine({ server: cfg.server, apiKey: cfg.apiKey, version: pkg.version, timeoutMs: 2500 })
      .catch(() => { /* registration is bookkeeping, never a reason to fail a command */ });
  } catch { /* older tree / no config: nothing to register */ }
});

// ── update: check now, download and stage; the next launch applies it ──────
program
  .command('update')
  .description('Check for a newer CLI, download and verify it (applies on the next launch)')
  .option('--check', 'Check and report only — do not download')
  .action(async (opts) => {
    const updater = require('./src/updater');
    const running = updater.runningInfo();
    console.log(`${C.gray}running v${running.version} · ${updater.isSourceCheckout() ? 'source checkout (never rewritten automatically)' : 'installed copy'}${C.reset}`);
    const pending = updater.pendingInfo();
    if (pending && !pending.appliedAt) {
      // Only a stage that can still apply is announced as one. A record left by
      // a build this install has already passed is not "staged" — saying
      // "applies on the next launch" for it promised an install that could
      // never happen (measured 2026-11-26: running v0.3.86, this line claimed
      // "⬆ staged v0.3.81 — applies on the next launch"). The TUI header already
      // reads it as current; the command had to say the same (§10, §50.1).
      if (pending.isCurrent || pending.unknown) {
        /* the stage is the running build, or describes no update at all: say nothing */
      } else if (pending.superseded) {
        console.log(`${C.gray}stale stage v${pending.version} — superseded by v${running.version}, nothing to apply${C.reset}`);
      } else {
        console.log(`${C.yellow}⬆ staged v${pending.version}${C.reset}${pending.blocked ? ` ${C.gray}(${pending.blocked} — not applied)${C.reset}` : ` ${C.gray}— applies on the next launch${C.reset}`}`);
      }
    }
    if (opts.check) return;
    process.stdout.write(`${C.gray}checking the server…${C.reset}\n`);
    const res = await updater.checkForUpdate();
    // "N commits behind" beside the version, the same figure the TUI header
    // reads before it installs (owner, 2026-11-26: "say in tui how many commits
    // is behind before installs like hermes"). Unknown is omitted, not guessed.
    const behind = Number(res.behind) > 0 ? ` \u00b7 ${res.behind} commit${res.behind === 1 ? '' : 's'} behind` : '';
    if (res.status === 'current') console.log(`${C.green}✓ up to date${C.reset} ${C.gray}(v${res.version || running.version})${C.reset}`);
    else if (res.status === 'staged') console.log(`${C.green}✓ v${res.version}${behind} downloaded and verified${C.reset} ${C.gray}— applies on the next launch${C.reset}`);
    else if (res.status === 'blocked') {
      // A git checkout is the owner's to move (§8), so the only route to a
      // self-updating install is the installer, which installs the published
      // package beside it (§42). Say that instead of leaving "pull" as a dead end.
      const origin = String(res.source || loadConfig().server || '').replace(/\/+$/, '');
      console.log(`${C.yellow}⬆ v${res.version}${behind} downloaded and verified${C.reset} ${C.gray}— source checkout: not applied automatically${C.reset}`);
      console.log(`${C.gray}  to switch this machine to a self-updating install (the checkout is left untouched):${C.reset}`);
      console.log(`${C.gray}    curl -fsSL ${origin || 'https://haksterai.com'}/install.sh | sh${C.reset}`);
    }
    else console.log(`${C.red}✗ update check failed${C.reset} ${C.gray}${res.reason || res.status}${C.reset}`);
  });

// ── login / logout / whoami: the magic link, verified in the browser ───────
// Owner 2026-11-23: "we need the auth flow for the login link magic link url
// browser verfication to hakster cli". Signing in never prints or passes the
// key around: it is written straight into ~/.hakster/config.json (mode 600).
program
  .command('login')
  .description('Sign in with a magic link — open it in the browser, press Allow, and the CLI is signed in')
  .option('-s, --server <url>', 'Server URL (default: the one already configured)')
  .option('--no-open', 'Print the link only — do not open a browser')
  .action(async (opts) => {
    const { login } = require('./src/login');
    const who = loadConfig();
    if (who.apiKey) {
      console.log(`${C.gray}A key is already stored for ${who.server || 'this server'} — signing in again replaces it.${C.reset}`);
    }
    const res = await login({ server: opts.server, open: opts.open !== false });
    if (!res.ok) {
      console.error(`${C.red}✗ not signed in${C.reset} ${C.gray}— ${res.reason}${C.reset}`);
      process.exitCode = 1;
      return;
    }
    const u = res.user || {};
    console.log(`${C.green}✓ signed in${C.reset} as ${u.username || u.email || 'this account'} ${C.gray}(${res.server})${C.reset}`);
    const cli = res.cli || {};
    if (cli.included) {
      console.log(`${C.green}✓ your plan includes the CLI${C.reset} ${C.gray}— run 'hakster tui' or 'hakster chat'.${C.reset}`);
      // Claude Code is part of the plan's CLI too: `hakster claude` installs it
      // into ~/.hakster/claude-code on first run and signs it in with this key,
      // so no local Claude Code and no Anthropic account are needed.
      console.log(`${C.gray}  Claude Code on this plan: 'hakster claude' (installs it once if you don't have it).${C.reset}`);
    } else {
      console.log(`${C.yellow}⚠ signed in, but this plan does not include the CLI.${C.reset}`);
      console.log(`${C.gray}Upgrade at ${res.server}${cli.upgrade || '/plans/'} — the agent tools unlock once the plan does.${C.reset}`);
    }
  });

program
  .command('logout')
  .description('Sign out of this machine (removes the stored key; nothing else is touched)')
  .action(() => {
    const { logout } = require('./src/login');
    const had = logout();
    console.log(had ? `${C.green}✓ signed out${C.reset} ${C.gray}— run 'hakster login' to sign in again.${C.reset}` : `${C.gray}Not signed in — nothing to do.${C.reset}`);
  });

program
  .command('whoami')
  .description('Show who this CLI is signed in as, and whether the plan includes the CLI')
  .option('-s, --server <url>', 'Server URL (default: the one already configured)')
  .option('--json', 'Print one machine-readable object (used by the installers)')
  .action(async (opts) => {
    const { whoami } = require('./src/login');
    const me = await whoami({ server: opts.server });
    // The installers read this to decide what to offer after signing in, so it
    // is one object, one line, and it never carries the key (§9, §23).
    if (opts.json) {
      const u = me.user || {};
      const cli = me.cli || {};
      console.log(JSON.stringify({
        signedIn: !!me.signedIn,
        server: me.server || null,
        reason: me.reason || null,
        // The account, by profile: handle, email and plan. The email is what
        // the CLI keys a user's own port block and projects to; it is never a
        // credential (§9, §23).
        user: me.signedIn
          ? { username: u.username || null, email: u.email || null, plan: u.plan || null }
          : null,
        profile: me.signedIn ? (me.profile || null) : null,
        cli: me.signedIn
          ? { included: !!cli.included, upgrade: cli.upgrade || '/plans/' }
          : null,
      }));
      return;
    }
    if (!me.signedIn) {
      console.log(`${C.yellow}not signed in${C.reset}${me.reason ? ` ${C.gray}(${me.reason})${C.reset}` : ''} ${C.gray}— run 'hakster login'.${C.reset}`);
      return;
    }
    const u = me.user || {};
    console.log(`${C.green}${u.username || u.email || 'account'}${C.reset}${u.email && u.username ? ` ${C.gray}· ${u.email}${C.reset}` : ''} ${C.gray}· plan ${u.plan || 'free'} · ${me.server}${C.reset}`);
    console.log((me.cli && me.cli.included)
      ? `${C.green}✓ the CLI is included on this plan${C.reset}`
      : `${C.yellow}⚠ the CLI is not included on this plan${C.reset} ${C.gray}— upgrade at ${me.server}${(me.cli && me.cli.upgrade) || '/plans/'}${C.reset}`);
  });

// ── machine: what this CLI measured about THIS box ────────────────────────
// Owner, 2026-12-01: "when users ask hakster to check cpu shouldnt say its our
// dell when its really not it a different machine hakster should pick up if cli
// is installed on any box". The agent is told the machine below on every run;
// this prints the same reading, so a customer (or support) can see exactly what
// the agent was given instead of guessing why an answer named the wrong host.
program
  .command('machine')
  .description('Show the machine this CLI measured, exactly as the agent is told it')
  .option('--json', 'Print one machine-readable object')
  .option('--prompt', 'Print the system-prompt block sent to the agent')
  .action((opts) => {
    const { hostSnapshot, machinePromptBlock } = require('./src/host-snapshot');
    const m = hostSnapshot();
    if (opts.json) { console.log(JSON.stringify(m)); return; }
    if (opts.prompt) { console.log(machinePromptBlock(m)); return; }
    const row = (k, v) => {
      if (v === null || v === undefined || v === '') return;
      console.log(`  ${C.gray}${k.padEnd(12)}${C.reset}${v}`);
    };
    const device = [m.manufacturer, m.product].filter(Boolean).join(' ');
    console.log(`${C.green}${m.hostname || 'unknown host'}${C.reset}${device ? ` ${C.gray}· ${device}${C.reset}` : ''}`);
    row('os', [m.os, m.kernel, m.arch].filter(Boolean).join(' '));
    row('form', m.chassis || null);
    row('cpu', m.cpu_model ? `${m.cpu_model}, ${m.cores} cores` : null);
    row('cpu%', m.cpu_pct != null ? `${m.cpu_pct}%` : null);
    row('load', m.load1 != null ? `${m.load1} / ${m.load5} / ${m.load15}` : null);
    row('memory', m.mem_total_gb != null ? `${m.mem_total_gb} GB total, ${m.mem_used_pct}% used` : null);
    row('swap', m.swap_used_gb != null ? `${m.swap_used_gb} of ${m.swap_total_gb} GB used` : null);
    row('disk', m.disk_free_gb != null ? `${m.disk_free_gb} GB free of ${m.disk_total_gb} GB` : null);
    row('uptime', m.uptime_s != null ? `${(m.uptime_s / 3600).toFixed(1)} h` : null);
    row('user', m.user || null);
    row('address', m.ip_primary || null);
    row('session', m.session_origin || null);
    row('platform', m.virtualization && m.virtualization !== 'none' ? m.virtualization : null);
    row('pkg mgr', m.package_manager || null);
    row('shell', m.shell || null);
    row('node', m.node_version || null);
    row('timezone', m.timezone || null);
    console.log(`${C.gray}This is the box the CLI runs on. It is what the agent is told — see --prompt.${C.reset}`);
  });

// ── doctor: why the dashboard did or did not open, in one block ───────────
// Owner, 2026-11-26 (Surface Pro): the paid CLI showed an input bar and no
// grids while every step reported success. The decision spans the Bun locator,
// the renderer's Bun floor, the optional @opentui platform package and the lane
// the launcher picks — so one command answers it, read-only, on any OS (§11).
program
  .command('doctor')
  .description('Show what the CLI can run here, and why the dashboard does or does not open')
  .option('--json', 'Print one machine-readable object')
  .action((opts) => {
    const doctor = require('./src/doctor');
    if (opts.json) {
      const which = doctor.lane();
      const renderer = doctor.rendererState();
      const cfg = doctor.configState();
      console.log(JSON.stringify({
        version: pkg.version,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        cliDir: doctor.CLI_DIR,
        haksterHome: process.env.HAKSTER_HOME || null,
        bunFloor: doctor.minBun(),
        renderer: { core: renderer.core, package: renderer.pkg, installed: renderer.have, ok: renderer.ok, why: renderer.why || null },
        lane: which.lane,
        laneReason: which.why,
        server: cfg.server || null,
        signedIn: cfg.signedIn,
      }));
      return;
    }
    for (const line of doctor.report()) {
      // One fact per line, never a secret: doctor.report() prints whether a key
      // is held, never the key (§9, §23).
      console.log(line);
    }
  });

// ── secret-scan: the gate, runnable on any platform ────────────────────────
// Owner, 2026-11-26: "windows flow is only thing left … we need to ace this".
// ~/bin/secret-scan.sh is POSIX only; the package ships the same rules in Node
// so a Windows install can run the gate the start card proves (§48).
program
  .command('secret-scan [paths...]')
  .description('Scan for leaked credentials (staged | tree | at REV | commits RANGE | deep)')
  .option('--staged', 'Added lines in the index (pre-commit mode)')
  .option('--tree', 'Every tracked file at HEAD')
  .option('--at <rev>', 'Every tracked file at REV')
  .option('--commits <range>', 'Files changed in a commit range')
  .option('--deep', 'Also match the live values in ~/.secrets.env')
  .option('--strict', 'Treat soft findings as failures too')
  .option('--quiet', 'Only set the exit code')
  .action((paths, opts) => {
    const argv = [];
    if (opts.staged) argv.push('--staged');
    if (opts.tree) argv.push('--tree');
    if (opts.at) argv.push('--at', opts.at);
    if (opts.commits) argv.push('--commits', opts.commits);
    if (opts.deep) argv.push('--deep');
    if (opts.strict) argv.push('--strict');
    if (opts.quiet) argv.push('--quiet');
    if (Array.isArray(paths) && paths.length) argv.push('--', ...paths);
    process.exitCode = require('./src/secret-scan').run(argv);
  });

// ── news: live AI + hacking headlines with real links ──────────────────────
// Owner 2026-11-23: "our cli need live links updates to all ai news out
// hacking etc". Reads the publishers' public feeds; never invents a headline,
// a time or a feed status (§10).
program
  .command('news [topic]')
  .description('Live AI, security and exploit-database headlines with links (ai | hack | exploit | all)')
  .option('-n, --limit <n>', 'How many headlines to show', '15')
  .option('--refresh', 'Ignore the 10-minute cache and fetch now')
  .option('--json', 'Print machine-readable JSON')
  .option('--open <n>', 'Open headline number n in the browser')
  .option('-w, --watch <seconds>', 'Keep refreshing and print only what is new (default 120 with no value)')
  .action(async (topic, opts) => {
    const { getNews, age } = require('./src/news');
    const alias = { hacking: 'hack', security: 'hack', exploits: 'exploit', db: 'exploit', cve: 'exploit', vulns: 'exploit' };
    const topics = !topic || topic === 'all' ? null : [alias[topic] || topic];
    if (topics && !['ai', 'hack', 'exploit'].includes(topics[0])) {
      console.error(`${C.red}✗ unknown topic '${topic}'${C.reset} ${C.gray}— use ai, hack, exploit or all${C.reset}`);
      process.exitCode = 1;
      return;
    }
    const limit = Math.max(1, Math.min(100, parseInt(opts.limit, 10) || 15));
    const openBrowser = (url) => {
      const { spawn } = require('child_process');
      const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
      const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
      try { const c = spawn(cmd, args, { stdio: 'ignore', detached: true }); c.on('error', () => {}); c.unref(); } catch { /* printed link is enough */ }
    };
    const render = (res) => {
      if (opts.json) { console.log(JSON.stringify(res, null, 2)); return; }
      const tagOf = (t) => (t === 'hack' ? `${C.red}hack${C.reset}` : t === 'exploit' ? `${C.yellow}exploit${C.reset}` : `${C.cyan}ai${C.reset}`);
      console.log(`${C.gray}${res.fromCache ? 'cached' : 'live'} · ${new Date(res.fetchedAt).toISOString()} · ${res.items.length} headline(s)${C.reset}`);
      res.items.slice(0, limit).forEach((it, i) => {
        const n = String(i + 1).padStart(2);
        const a = age(it.ts);
        console.log(`${C.green}${n}${C.reset} ${tagOf(it.topic)} ${C.gray}${it.source}${a ? ` · ${a}` : ''}${C.reset}`);
        console.log(`   ${it.title}`);
        console.log(`   ${C.blue}${it.url}${C.reset}`);
      });
      if (res.errors && res.errors.length) {
        console.log(`${C.yellow}⚠ ${res.errors.length} feed(s) unavailable${C.reset} ${C.gray}— ${res.errors.map((e) => `${e.source}: ${e.error}`).join(' · ')}${C.reset}`);
      }
      if (!res.items.length) console.log(`${C.yellow}No headlines came back from any feed right now.${C.reset}`);
    };

    let res = await getNews({ refresh: !!opts.refresh, topics });
    if (opts.open) {
      const idx = parseInt(opts.open, 10) - 1;
      const it = res.items[idx];
      if (!it) { console.error(`${C.red}✗ no headline ${opts.open}${C.reset}`); process.exitCode = 1; return; }
      console.log(`${C.green}→${C.reset} ${it.title}\n  ${it.url}`);
      openBrowser(it.url);
      return;
    }
    render(res);

    if (opts.watch !== undefined) {
      const every = Math.max(30, parseInt(opts.watch, 10) || 120) * 1000;
      const seen = new Set(res.items.map((it) => it.url));
      console.log(`${C.gray}watching — new headlines appear here; Ctrl+C stops. (every ${every / 1000}s)${C.reset}`);
      const timer = setInterval(async () => {
        if (!process.stdout.isTTY) return; // never spin in a piped call
        const next = await getNews({ refresh: true, topics });
        const fresh = next.items.filter((it) => !seen.has(it.url));
        for (const it of fresh.slice(0, limit)) {
          seen.add(it.url);
          const a = age(it.ts);
          console.log(`${C.green}new${C.reset} ${C.gray}${it.source}${a ? ` · ${a}` : ''}${C.reset}`);
          console.log(`    ${it.title}\n    ${C.blue}${it.url}${C.reset}`);
        }
      }, every);
      const stop = () => { clearInterval(timer); process.exit(0); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
  });

// ── shodan: live host search, key kept in-process ──────────────────────────
program
  .command('shodan <query...>')
  .description('Search Shodan live and print host links (needs a key: hakster config set shodanKey — hidden prompt)')
  .option('-n, --limit <n>', 'How many hosts to show', '10')
  .option('--host', 'Treat the argument as one IP/hostname to look up instead of a search')
  .option('--json', 'Print machine-readable JSON')
  .action(async (queryParts, opts) => {
    const shodan = require('./src/shodan');
    const query = Array.isArray(queryParts) ? queryParts.join(' ') : String(queryParts || '');
    const needKey = () => {
      console.error(`${C.yellow}No Shodan API key is set.${C.reset}`);
      console.error(`${C.gray}Add it without it touching your shell history:  hakster config set shodanKey${C.reset} ${C.gray}(typed hidden)${C.reset}`);
      console.error(`${C.gray}or export SHODAN_API_KEY in the environment this terminal runs in.${C.reset}`);
      process.exitCode = 1;
    };
    if (!shodan.apiKey()) { needKey(); return; }

    if (opts.host) {
      const r = await shodan.host(query.trim());
      if (!r.ok) {
        console.error(`${C.red}✗ Shodan: ${r.reason}${C.reset}`);
        if (r.needsKey) needKey();
        process.exitCode = 1;
        return;
      }
      if (opts.json) { console.log(JSON.stringify({ link: r.link, host: r.host }, null, 2)); return; }
      const h = r.host || {};
      console.log(`${C.green}${query}${C.reset} ${C.gray}${[h.org, h.os, h.country_name].filter(Boolean).join(' · ')}${C.reset}`);
      const ports = (Array.isArray(h.ports) ? h.ports : (Array.isArray(h.data) ? h.data.map((d) => d.port) : [])).filter(Boolean);
      console.log(`  ports: ${ports.length ? ports.join(', ') : 'none reported'}`);
      if (Array.isArray(h.hostnames) && h.hostnames.length) console.log(`  hostnames: ${h.hostnames.join(', ')}`);
      if (Array.isArray(h.vulns) && h.vulns.length) console.log(`  ${C.yellow}vulns: ${h.vulns.join(', ')}${C.reset}`);
      console.log(`  ${C.blue}${r.link}${C.reset}`);
      return;
    }

    const r = await shodan.search(query, { limit: Math.max(1, Math.min(50, parseInt(opts.limit, 10) || 10)) });
    if (!r.ok) {
      console.error(`${C.red}✗ Shodan: ${r.reason}${C.reset}`);
      if (r.needsKey) needKey();
      process.exitCode = 1;
      return;
    }
    if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
    console.log(`${C.gray}"${query}" — ${r.total} result(s), showing ${r.matches.length}${C.reset}`);
    r.matches.forEach((m, i) => {
      const n = String(i + 1).padStart(2);
      const bits = [m.org, m.product, m.transport].filter(Boolean).join(' · ');
      console.log(`${C.green}${n}${C.reset} ${m.ip}${m.port ? `:${m.port}` : ''} ${C.gray}${bits}${C.reset}`);
      if (m.hostnames.length) console.log(`   ${C.gray}${m.hostnames.join(', ')}${C.reset}`);
      console.log(`   ${C.blue}${m.link}${C.reset}`);
    });
    if (!r.matches.length) console.log(`${C.yellow}No hosts matched that query.${C.reset}`);
  });

// ── config ──────────────────────────────────────────────────────────────
const configCmd = program.command('config').description('Manage CLI configuration');

configCmd
  .command('set <key> [value]')
  .description('Set a config value (e.g. server URL). A credential key prompts for hidden input — never pass it on the command line.')
  .action((key, value) => {
    const cfg = loadConfig();
    if (value !== undefined) {
      cfg[key] = value;
      saveConfig(cfg);
      if (_SECRET_CONFIG_KEY.test(key)) {
        console.log(`${C.yellow}⚠ a credential was given on the command line, so it may be in your shell history — run 'hakster login' or set it again with hidden input if that matters.${C.reset}`);
      }
      return;
    }
    // No value on the line: read it hidden, the same way secret-add does (§23).
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = function (string) {
      if (rl.stdoutMuted) rl.output.write('*');
      else rl.output.write(string);
    };
    rl.stdoutMuted = true;
    process.stdout.write(`${C.green}${key}${C.reset} (typed hidden, Enter to save): `);
    rl.question('', (v) => {
      rl.close();
      process.stdout.write('\n');
      const val = String(v || '');
      if (!val) { console.log(`${C.red}✗ empty — nothing saved.${C.reset}`); return; }
      cfg[key] = val;
      saveConfig(cfg);
      console.log(`${C.green}✓ ${key} saved${C.reset} ${C.gray}(${_shownConfigValue(key, val)})${C.reset}`);
    });
  });

// A config value that is a credential is never printed (§9, §23): the caller
// sees whether it is set and how long it is, which is enough to know it works.
const _SECRET_CONFIG_KEY = /key|token|password|secret|passphrase/i;
function _shownConfigValue(k, v) {
  if (!_SECRET_CONFIG_KEY.test(String(k))) return String(v);
  const s = String(v == null ? '' : v);
  return s ? `•••• (${s.length} chars, set)` : '(not set)';
}

configCmd
  .command('get <key>')
  .description('Get a config value (credential values are masked)')
  .action((key) => {
    const cfg = loadConfig();
    console.log(cfg[key] === undefined || cfg[key] === '' ? '(not set)' : _shownConfigValue(key, cfg[key]));
  });

configCmd
  .command('list')
  .description('Show all config (credential values are masked)')
  .action(() => {
    const cfg = loadConfig();
    if (Object.keys(cfg).length === 0) {
      console.log('(empty — run: hakster config set server http://your-server:3579)');
    } else {
      for (const [k, v] of Object.entries(cfg)) console.log(`${k} = ${_shownConfigValue(k, v)}`);
    }
  });

// ── sudo: set the system/sudo password the agent uses for elevated commands ──
configCmd
  .command('sudo')
  .description('Set the sudo/danger password the agent uses for elevated shell commands (input hidden).')
  .option('-c, --clear', 'Remove the stored sudo/danger password')
  .action((opts) => {
    if (opts.clear) {
      const cfg = loadConfig();
      delete cfg.dangerPassword;
      saveConfig(cfg);
      console.log(`${C.green}✓ sudo/danger password cleared.${C.reset}`);
      return;
    }
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Hide the typed password
    rl._writeToOutput = function (string) {
      if (rl.stdoutMuted) rl.output.write('*');
      else rl.output.write(string);
    };
    process.stdout.write(`${C.yellow}🔑 Enter the sudo/danger password for the agent${C.reset} (typed hidden, Enter to save): `);
    rl.stdoutMuted = true;
    rl.question('', (pwd) => {
      rl.close();
      process.stdout.write('\n');
      const pw = (pwd || '').trim();
      if (!pw) { console.log(`${C.red}✗ empty password — nothing saved.${C.reset}`); return; }
      const cfg = loadConfig();
      cfg.dangerPassword = pw;
      saveConfig(cfg);
      console.log(`${C.green}✓ sudo/danger password saved.${C.reset} ${C.gray}(stored in ~/.hakster/config.json as dangerPassword; the server pipes it via sudo -S for elevated commands. Also exportable as HAKSTER_DANGER_PASSWORD.)${C.reset}`);
    });
  });

// ── ls ──────────────────────────────────────────────────────────────────
program
  .command('ls [path]')
  .description('List files in server workspace')
  .action(async (dirPath = '/') => {
    const { server } = getConfig();
    try {
      const data = await fetchJson(`${server}/api/fs/list?path=${encodeURIComponent(dirPath)}`);
      if (Array.isArray(data)) {
        for (const item of data) {
          const type = item.type === 'dir' ? 'd' : 'f';
          const size = item.size ? String(item.size).padStart(8) : '       -';
          console.log(`${type} ${size}  ${item.name}`);
        }
      } else {
        console.log(JSON.stringify(data, null, 2));
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
    }
  });

// ── download ────────────────────────────────────────────────────────────
program
  .command('download <path>')
  .description('Download a file from the server')
  .option('-o, --output <file>', 'Save to specific file path')
  .action(async (filePath, opts) => {
    const { server } = getConfig();
    try {
      const res = await fetchUrl(`${server}/api/fs/download?path=${encodeURIComponent(filePath)}`);
      const fileName = opts.output || path.basename(filePath);
      const outPath = path.resolve(fileName);
      const writeStream = fs.createWriteStream(outPath);
      res.pipe(writeStream);
      writeStream.on('finish', () => {
        const size = fs.statSync(outPath).size;
        console.log(`Downloaded ${fileName} (${size} bytes) -> ${outPath}`);
      });
      writeStream.on('error', (err) => console.error(`Write error: ${err.message}`));
    } catch (err) {
      console.error(`Error: ${err.message}`);
    }
  });

// ── balance ─────────────────────────────────────────────────────────────
// Read the live Stripe account balance from the owner's account. The CLI only
// ever receives figures: the key stays on the server and the balance is read
// through the existing owner-only, read-only Stripe bridge (§9, §23, §52).
// `--local` reads the project's own .env on this box through the same
// read-only script, for when the server is down.
function _fmtMoney(amount, currency) {
  const value = Number(amount || 0) / 100;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency || 'usd').toUpperCase() }).format(value);
  } catch { return `${value.toFixed(2)} ${String(currency || 'usd').toUpperCase()}`; }
}

function _printBalance(available, pending, mode) {
  console.log(`Stripe balance · ${mode === 'test' ? 'test' : 'live'} account`);
  if (!(available || []).length && !(pending || []).length) console.log('  (no balance entries)');
  for (const e of available || []) console.log(`  available  ${_fmtMoney(e.amount, e.currency)}`);
  for (const e of pending || []) console.log(`  pending    ${_fmtMoney(e.amount, e.currency)}`);
}

program
  .command('balance')
  .description("Show the Stripe account balance (available + pending)")
  .option('--json', 'Print the raw balance JSON')
  .option('--local', "Read this box's own server/.env through scripts/stripe-balance.cjs")
  .action(async (opts) => {
    const runLocal = () => {
      const { spawnSync } = require('child_process');
      const script = path.join(__dirname, '..', 'scripts', 'stripe-balance.cjs');
      if (!fs.existsSync(script)) return false;
      const r = spawnSync(process.execPath, [script, ...(opts.json ? ['--json'] : [])], { stdio: 'inherit' });
      return r.status === 0 ? 0 : r.status || 1;
    };
    if (opts.local) {
      const code = runLocal();
      if (code === false) {
        console.error('scripts/stripe-balance.cjs is not present in this install — use the server route (drop --local).');
        process.exit(1);
      }
      process.exit(code);
    }
    const cfg = loadConfig();
    if (!cfg.server) {
      const code = runLocal();
      if (code !== false) process.exit(code);
      console.error('No server configured. Run: hakster config set server http://your-server:3579');
      process.exit(1);
    }
    // The key rides in x-api-key, which the API checks before any bearer token
    // (fetchUrl also stamps the ambient HAKSTER_API_KEY there, and that can be
    // a non-owner agent key). This route is owner-only by design (§52).
    const headers = {};
    const ownerKey = cfg.ownerApiKey || cfg.apiKey;
    if (ownerKey) headers['x-api-key'] = ownerKey;
    try {
      const data = await fetchJson(`${cfg.server}/api/admin/stripe-cli?balance=1`, { headers, timeoutMs: 20000 });
      const balance = data && data.balance;
      if (!balance || balance.error) {
        // A server that predates the balance flag answers without the field —
        // on the box that holds the key, read it locally instead of failing.
        const code = runLocal();
        if (code !== false) process.exit(code);
        console.error(`Stripe balance unavailable: ${(balance && balance.error) || 'no balance in the response'}`);
        process.exit(1);
      }
      if (opts.json) console.log(JSON.stringify(balance, null, 2));
      else _printBalance(balance.available, balance.pending, balance.mode);
    } catch (err) {
      const refused = /\b(401|403)\b/.test(String(err.message));
      if (!refused) {
        const code = runLocal();
        if (code !== false) process.exit(code);
      }
      const hint = refused ? ' (this command is owner-only)' : '';
      console.error(`Stripe balance unavailable: ${err.message}${hint}`);
      process.exit(1);
    }
  });

// ── health ──────────────────────────────────────────────────────────────
program
  .command('health')
  .description('Check if server is online')
  .action(async () => {
    const { server } = getConfig();
    try {
      const data = await fetchJson(`${server}/api/health`);
      console.log(`Server: ${server}`);
      console.log(`Status: ${data.status}`);
      console.log(`Providers: ${(data.providers || []).join(', ')}`);
    } catch (err) {
      console.error(`Server unreachable: ${err.message}`);
      process.exit(1);
    }
  });

// ── status ──────────────────────────────────────────────────────────────
program
  .command('status')
  .description('Show CLI config and server connection status')
  .action(async () => {
    const cfg = loadConfig();
    console.log('Config:');
    if (Object.keys(cfg).length === 0) {
      console.log('  (empty — run: hakster config set server http://your-server:3579)');
    } else {
      // Secrets stay out of stdout: a key/token/password value is shown as its
      // first 8 characters plus its length, never in full (CLAUDE.md §23).
      const MASK_RE = /(api[-_]?key|token|secret|password)/i;
      const shown = (k, v) => {
        const s = typeof v === 'string' ? v : JSON.stringify(v);
        if (!s || !MASK_RE.test(k)) return s;
        return `${s.slice(0, 8)}… (${s.length} chars)`;
      };
      for (const [k, v] of Object.entries(cfg)) console.log(`  ${k} = ${shown(k, v)}`);
    }
    if (cfg.server) {
      try {
        const data = await fetchJson(`${cfg.server}/api/health`);
        console.log(`\nServer: ${cfg.server}`);
        console.log(`Status: ${data.status}`);
      } catch {
        console.log(`\nServer: ${cfg.server} (unreachable)`);
      }
    }
    // Show machine profile
    try {
      const profile = mem.getMachineProfile();
      console.log(`\n${C.cyan}Machine:${C.reset}`);
      console.log(`  ${mem.formatMachineProfile(profile).split('\n').join('\n  ')}`);
    } catch {}
  });

// ── chat (full autonomous agent REPL) ───────────────────────────────────
program
  .command('chat')
  .description('Full autonomous AI agent — type tasks, it runs tools and loops until done')
  .option('-s, --system <prompt>', 'System prompt for the session')
  .option('-m, --model <model>', 'Model to use (e.g. glm-5.1:cloud-ctx)')
  .option('-p, --provider <name>', 'Provider (ollama, openai, anthropic, etc)')
  .option('--no-full-auto', 'Disable full autonomous mode (require confirmations)')
  .option('--low-token', 'Enable low-token mode (aggressive context limits to save credits)')
  .option('--fresh', 'Start fresh - ignore saved conversation history')
  .action(async (opts) => {
    let serverCfg = {};
    try { serverCfg = getConfig(); } catch { /* no server configured */ }
    const { server, apiKey } = serverCfg;
    const readline = require('readline');
    // Only the tail of the last session is restored: a full transcript of
    // tens of thousands of tokens made every reply slow (and often empty).
    const history = (opts.fresh ? [] : loadHistory().slice(-8));
    // ── Session-wide tool call log (table of contents) ──
    // Every tool call gets a persistent #id (never resets within the session) so
    // the user can say "check #25" and both of us can find exactly which call that was.
    let sessionToolSeq = 0;
    const sessionToolLog = []; // [{id, name, argStr, status, preview, ms, turn}]
    if (!opts.fresh && history.length > 0) {
      console.log(`${C.gray}  ~ restored ${history.length} message(s) from last session${C.reset}\n`);
    }

    // ── Auto-init: use cached startup result or fetch fresh ──
    let autoInitFragment = '';
    try {
      if (_startupSteering) {
        autoInitFragment = '\n\n' + _startupSteering;
      } else {
        const initResult = await autolearn.autoInit(process.cwd());
        if (initResult && initResult.steering) autoInitFragment = '\n\n' + initResult.steering;
      }
    } catch (_) { /* non-blocking */ }

    const sysPrompt = opts.system || '';

    // ── Load trust config for offline mode ──
    const trustCfg = mem.loadTrust();
    try { await syncLocalMemoryToServer(server, apiKey); } catch (_) {}

    // ── Print banner via ui module ──
    // `HAKSTER_NO_SPLASH=1` / `NO_SPLASH=1` skips the full splash for scripted
    // or quick sessions. The one-line header still prints command hints.
    const noSplash = process.env.HAKSTER_NO_SPLASH === '1' || process.env.NO_SPLASH === '1';
    if (noSplash) {
      console.log(`${C.green}  👻 HAKSTER-AI AGENT${C.reset}  ${C.gray}·${C.reset}  ${C.gray}autonomous mode${C.reset}`);
      console.log(`${C.gray}  Commands: /menu /help /tools /models /clear /exit${C.reset}\n`);
    } else {
      try {
        const usbRoot = mem.findUSB();
        ui.printBanner(usbRoot, trustCfg);
      } catch {
        // Fallback to simple banner if ui fails
        console.log();
        console.log(`${C.green}  👻 HAKSTER-AI AGENT${C.reset}  ${C.gray}·${C.reset}  ${C.gray}autonomous mode${C.reset}`);
        console.log(`${C.gray}  Commands: /menu /help /tools /models /clear /exit${C.reset}`);
        console.log();
      }
    }

    // ── Show offline mode status ──
    if (_offlineMode) {
      console.log(`${C.yellow}  ⚠ OFFLINE MODE — using local providers (no server)${C.reset}\n`);
    }

    // ── Low throttle mode: slow down sends to reduce server load/credits ──
    const LOW_THROTTLE = !!(opts.lowToken || process.env.HAKSTER_LOW_THROTTLE);
    const THROTTLE_DELAY_MS = parseInt(process.env.HAKSTER_THROTTLE_MS || '3000', 10);
    let _lastSendTime = 0;

    // ── Show low throttle status ──
    if (LOW_THROTTLE) {
      console.log(`${C.yellow}  🐢 LOW THROTTLE MODE — ${THROTTLE_DELAY_MS / 1000}s cooldown between sends (set HAKSTER_THROTTLE_MS to change)${C.reset}\n`);
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: `${C.green}ghost@hakster>${C.reset} `,
    });

    let pending = false;
    rl.prompt();

    // ── Helper: handle all slash commands ──
    async function handleSlashCommand(text) {
      const parts = text.split(/\s+/);
      const cmd = parts[0];
      const arg = parts.slice(1).join(' ');

      // ── Exit / quit ──
      if (cmd === '/exit' || cmd === '/quit' || cmd === 'exit' || cmd === 'quit') {
        rl.close();
        return true;
      }

      // ── Clear ──
      if (cmd === '/clear') {
        history.length = 0;
        clearHistory();
        console.log(`${C.gray}history cleared${C.reset}`);
        rl.prompt();
        return true;
      }

      // ── Menu (the palette, in the scrolling shell) ──
      // HakTerm's `/menu` popout, printed as a box. The dashboard TUIs open the
      // real popout dialog; here the same commands are listed with what they do.
      if (cmd === '/menu') {
        const rows = [
          ['/help', 'keys and every command'],
          ['/tools  /mcp', 'MCP servers and their tools'],
          ['/models', 'available models per provider'],
          ['/clear', 'clear this session history'],
          ['/menu', 'this list'],
          ['/exit', 'leave the CLI'],
        ];
        const w = Math.max(...rows.map(([c, d]) => c.length + d.length)) + 6;
        console.log(`${C.cyan}┌${'─'.repeat(w)}┐${C.reset}`);
        console.log(`${C.cyan}│${C.reset} ${C.bold}MENU${C.reset}${' '.repeat(w - 6)}${C.cyan}│${C.reset}`);
        console.log(`${C.cyan}├${'─'.repeat(w)}┤${C.reset}`);
        for (const [c, d] of rows) {
          const line = ` ${c.padEnd(13)} ${d}`;
          console.log(`${C.cyan}│${C.reset}${line}${' '.repeat(Math.max(0, w - line.length))}${C.cyan}│${C.reset}`);
        }
        console.log(`${C.cyan}└${'─'.repeat(w)}┘${C.reset}`);
        console.log(`${C.gray}  dashboard TUI: /menu opens the same list as a popout dialog${C.reset}`);
        rl.prompt();
        return true;
      }

      // ── Help ──
      if (cmd === '/help') {
        ui.showHelp();
        rl.prompt();
        return true;
      }

      // ── Tools / MCP ──
      if (cmd === '/tools' || cmd === '/mcp') {
        if (_offlineMode) {
          // Show local tool definitions
          console.log(`${C.cyan}Local Tools (offline mode):${C.reset}`);
          for (const t of (tools.TOOL_DEFINITIONS || [])) {
            console.log(`  ${C.green}${t.name}${C.reset} ${C.gray}— ${t.description || ''}${C.reset}`);
          }
        } else if (server) {
          try {
            const headers = apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {};
            const data = await fetchJson(`${server}/api/agent/mcp-status`, { headers });
            // The server answers an array of { name, initialized, lazy, toolCount, tools }.
            // Older builds answered an object keyed by name — accept both, and never
            // print a bare array index ("0", "1", …) as if it were a server name.
            const raw = data.servers || data || [];
            const list = Array.isArray(raw)
              ? raw.map((s) => (s && typeof s === 'object' ? s : { name: String(s), tools: [] }))
              : Object.entries(raw).map(([n, s]) => ({ name: n, ...(s && typeof s === 'object' ? s : { tools: [] }) }));
            let total = 0;
            for (const info of list) {
              const name = info.name || '?';
              const toolList = Array.isArray(info.tools) ? info.tools : [];
              const count = Number.isFinite(info.toolCount) ? info.toolCount : toolList.length;
              total += count;
              const state = info.initialized === false || info.lazy ? ' (lazy)' : '';
              console.log(`  ${C.green}${name}${C.reset} ${C.gray}(${count} tools)${state}${C.reset}`);
              for (const t of toolList.slice(0, 5)) console.log(`    ${C.gray}•${C.reset} ${typeof t === 'string' ? t : t.name}`);
            }
            console.log(`  ${C.cyan}Total: ${total} tools from ${list.length} servers${C.reset}`);
            // Configured but absent from the live list = a real gap, not laziness.
            try {
              const belt = await fetchJson(`${server}/api/mcp/servers`, { headers, timeoutMs: 8000 });
              const configured = Array.isArray(belt && belt.servers) ? belt.servers : [];
              const live = new Set(list.map((s) => String(s.name || '').toLowerCase()));
              const missing = configured.filter((s) => s && s.name && !live.has(String(s.name).toLowerCase()));
              if (missing.length) {
                console.log(`  ${C.yellow}Configured but not connected:${C.reset} ${missing.map((s) => s.name).join(', ')}`);
              }
            } catch { /* optional */ }
          } catch (e) { console.log(`${C.red}${e.message}${C.reset}`); }
        }
        rl.prompt();
        return true;
      }

      // ── Models ──
      if (cmd === '/models') {
        if (_offlineMode) {
          const prov = _offlineProvider || providers.getBestProvider();
          if (prov) {
            console.log(`${C.cyan}Offline provider:${C.reset}`);
            console.log(`  ${C.green}${prov.name}${C.reset} ${C.gray}— model: ${prov.model || 'default'}${C.reset}`);
          } else {
            console.log(`${C.red}No offline provider available${C.reset}`);
          }
        } else if (server) {
          try {
            const health = await fetchJson(`${server}/api/health`);
            for (const p of (health.providers || [])) {
              try {
                const data = await fetchJson(`${server}/api/providers/${p}/models`);
                const models = data.models || [];
                if (models.length) {
                  console.log(`  ${C.green}[${p}]${C.reset}`);
                  for (const m of models.slice(0, 8)) console.log(`    ${C.gray}•${C.reset} ${typeof m === 'string' ? m : m.id}`);
                }
              } catch {}
            }
          } catch (e) { console.log(`${C.red}${e.message}${C.reset}`); }
        }
        rl.prompt();
        return true;
      }

      // ── Memory ──
      if (cmd === '/memory') {
        if (parts[1] === 'add') {
          const fact = parts.slice(2).join(' ');
          if (fact) {
            const m = mem.loadMemory();
            mem.memAddNote(m, fact);
            mem.saveMemory(m);
            const synced = await saveServerMemory(server, apiKey, {
              category: 'context',
              key: `cli_manual_${Date.now()}`,
              value: fact,
              source: 'cli',
              confidence: 0.95,
            });
            console.log(`${C.green}✓ Memory added${synced ? ' + synced' : ''}: ${fact}${C.reset}`);
          } else {
            console.log(`${C.yellow}Usage: /memory add <text>${C.reset}`);
          }
        } else if (parts[1] === 'clear') {
          const m = mem.loadMemory();
          mem.memClear(m);
          mem.saveMemory(m);
          console.log(`${C.gray}Memory cleared${C.reset}`);
        } else {
          const m = mem.loadMemory();
          const notes = mem.memGetNotes(m);
          if (notes.length === 0) {
            console.log(`${C.gray}No memory notes saved${C.reset}`);
          } else {
            console.log(`${C.cyan}Memory notes (${notes.length}):${C.reset}`);
            notes.forEach((n, i) => console.log(`  ${C.gray}${i + 1}.${C.reset} ${n}`));
          }
        }
        rl.prompt();
        return true;
      }

      // ── Trust ──
      if (cmd === '/trust') {
        if (parts[1] === 'add') {
          const p = parts[2];
          if (p) {
            const tc = mem.loadTrust();
            mem.trustPath(p, tc);
            console.log(`${C.green}✓ Trusted: ${p}${C.reset}`);
          } else {
            console.log(`${C.yellow}Usage: /trust add <path>${C.reset}`);
          }
        } else if (parts[1] === 'remove') {
          const p = parts[2];
          if (p) {
            const tc = mem.loadTrust();
            mem.untrustPath(p, tc);
            console.log(`${C.gray}✗ Untrusted: ${p}${C.reset}`);
          } else {
            console.log(`${C.yellow}Usage: /trust remove <path>${C.reset}`);
          }
        } else {
          const tc = mem.loadTrust();
          console.log(`${C.cyan}Trusted paths:${C.reset}`);
          for (const t of (tc.trusted || [])) console.log(`  ${C.green}✓${C.reset} ${t}`);
        }
        rl.prompt();
        return true;
      }

      // ── Providers ──
      if (cmd === '/providers') {
        const inv = providers.collectProviderInventory();
        console.log(`\n${C.cyan}Available Providers:${C.reset}\n`);
        for (const p of inv) {
          const sc = p.status === '✓' ? C.green : C.red;
          console.log(`  ${sc}${p.status}${C.reset} ${p.name.padEnd(14)} ${C.gray}${p.reason}${C.reset} ${C.dim}${p.cost}${C.reset}`);
        }
        console.log();
        rl.prompt();
        return true;
      }

      // ── Fallbacks ──
      if (cmd === '/fallbacks') {
        ui.listFallbacks();
        rl.prompt();
        return true;
      }

      // ── USB ──
      if (cmd === '/usb') {
        if (parts[1] === 'sync') {
          const results = mem.syncToAllUSBs([
            mem.MEMORY_FILE_NEW,
            mem.TRUST_FILE_NEW,
            providers.HOME + '/.hakster-ai-config.json',
          ].filter(f => { try { return fs.existsSync(f); } catch { return false; } }));
          if (results.length === 0) {
            console.log(`${C.yellow}No USB drives mounted${C.reset}`);
          } else {
            for (const r of results) {
              console.log(`  ${r.ok ? C.green + '✓' : C.red + '✗'}${C.reset} ${r.src} → ${r.dest || 'failed'}`);
            }
          }
        } else {
          const status = mem.usbStatus();
          if (status.mounted) {
            console.log(`${C.green}✓ USB mounted: ${status.path}${C.reset}`);
            console.log(`  ${C.gray}All mounts: ${status.paths.join(', ')}${C.reset}`);
            if (status.files.length) {
              console.log(`  ${C.gray}Files: ${status.files.join(', ')}${C.reset}`);
            }
          } else {
            console.log(`${C.yellow}No USB drives mounted${C.reset}`);
          }
        }
        rl.prompt();
        return true;
      }

      // ── Team ──
      if (cmd === '/team') {
        if (parts[1]) {
          const wf = ui.TEAM_WORKFLOWS[parts[1]];
          if (wf) {
            console.log(`${C.cyan}Team Workflow: ${wf.name}${C.reset}`);
            console.log(`  ${C.gray}${wf.desc}${C.reset}`);
            console.log(`  ${C.gray}Agents: ${wf.agents.map(a => {
              const agent = ui.AGENT_TEAM[a];
              return agent ? `${agent.emoji} ${agent.name}` : a;
            }).join(' → ')}${C.reset}`);
          } else {
            console.log(`${C.yellow}Unknown workflow: ${parts[1]}${C.reset}`);
            console.log(`${C.gray}Available: ${Object.keys(ui.TEAM_WORKFLOWS).join(', ')}${C.reset}`);
          }
        } else {
          console.log(`\n${C.cyan}Agent Team Roster:${C.reset}\n`);
          for (const [id, agent] of Object.entries(ui.AGENT_TEAM)) {
            console.log(`  ${agent.emoji} ${C.green}${agent.name}${C.reset} ${C.gray}[${id}] ${agent.callerId}${C.reset}`);
          }
          console.log(`\n${C.cyan}Team Workflows:${C.reset}\n`);
          for (const [id, wf] of Object.entries(ui.TEAM_WORKFLOWS)) {
            console.log(`  ${C.green}${id}${C.reset} ${C.gray}— ${wf.name}: ${wf.desc}${C.reset}`);
          }
          console.log();
        }
        rl.prompt();
        return true;
      }

      // ── Status (full system) ──
      if (cmd === '/status') {
        // Machine profile
        try {
          const profile = mem.getMachineProfile();
          console.log(`\n${C.cyan}Machine Profile:${C.reset}`);
          console.log(`  ${mem.formatMachineProfile(profile).split('\n').join('\n  ')}`);
        } catch {}
        // Providers
        console.log(`\n${C.cyan}Providers:${C.reset}`);
        const inv = providers.collectProviderInventory();
        for (const p of inv.slice(0, 8)) {
          const sc = p.status === '✓' ? C.green : C.red;
          console.log(`  ${sc}${p.status}${C.reset} ${p.name}`);
        }
        // Server
        if (server) {
          try {
            const data = await fetchJson(`${server}/api/health`, { timeoutMs: 3000 });
            console.log(`\n${C.cyan}Server:${C.reset} ${C.green}${data.status}${C.reset}`);
          } catch {
            console.log(`\n${C.cyan}Server:${C.reset} ${C.red}unreachable${C.reset}`);
          }
        } else {
          console.log(`\n${C.cyan}Server:${C.reset} ${C.gray}not configured${C.reset}`);
        }
        // Memory
        const m = mem.loadMemory();
        const notes = mem.memGetNotes(m);
        console.log(`\n${C.cyan}Memory:${C.reset} ${notes.length} notes`);
        // USB
        const usbSt = mem.usbStatus();
        console.log(`${C.cyan}USB:${C.reset} ${usbSt.mounted ? C.green + usbSt.path : C.gray + 'not mounted'}${C.reset}`);
        console.log();
        rl.prompt();
        return true;
      }

      // ── Local filesystem listing ──
      if (cmd === '/ls') {
        const dirPath = parts[1] || process.cwd();
        try {
          const items = fs.readdirSync(dirPath, { withFileTypes: true });
          for (const item of items) {
            const type = item.isDirectory() ? 'd' : 'f';
            try {
              const stat = fs.statSync(path.join(dirPath, item.name));
              const size = String(stat.size).padStart(8);
              console.log(`${type} ${size}  ${item.name}`);
            } catch {
              console.log(`${type}        -  ${item.name}`);
            }
          }
        } catch (e) {
          console.log(`${C.red}Error: ${e.message}${C.reset}`);
        }
        rl.prompt();
        return true;
      }

      // ── Cat (read local file) ──
      if (cmd === '/cat') {
        const filePath = parts[1];
        if (!filePath) {
          console.log(`${C.yellow}Usage: /cat <path>${C.reset}`);
        } else {
          try {
            const content = fs.readFileSync(filePath, 'utf8');
            console.log(content);
          } catch (e) {
            console.log(`${C.red}Error: ${e.message}${C.reset}`);
          }
        }
        rl.prompt();
        return true;
      }

      // ── Run (local shell command) ──
      if (cmd === '/run') {
        const shellCmd = parts.slice(1).join(' ');
        if (!shellCmd) {
          console.log(`${C.yellow}Usage: /run <command>${C.reset}`);
        } else {
          try {
            const { execSync } = require('child_process');
            const output = execSync(shellCmd, { encoding: 'utf8', timeout: 30000, maxBuffer: 5 * 1024 * 1024 });
            console.log(output);
          } catch (e) {
            console.log(`${C.red}${e.message}${C.reset}`);
          }
        }
        rl.prompt();
        return true;
      }

      // ── History ──
      if (cmd === '/history') {
        if (history.length === 0) {
          console.log(`${C.gray}No conversation history${C.reset}`);
        } else {
          console.log(`${C.cyan}Conversation History (${history.length} messages):${C.reset}`);
          history.forEach((m, i) => {
            const role = m.role === 'user' ? C.green + 'user' : C.cyan + 'assistant';
            const preview = (m.content || '').slice(0, 80).replace(/\n/g, ' ');
            console.log(`  ${C.gray}${i + 1}.${C.reset} ${role}${C.reset} ${C.gray}${preview}${m.content.length > 80 ? '...' : ''}${C.reset}`);
          });
        }
        rl.prompt();
        return true;
      }

      // ── Table of contents: list every tool call this session with its #id ──
      if (cmd === '/toc') {
        if (sessionToolLog.length === 0) {
          console.log(`${C.gray}No tool calls yet this session${C.reset}`);
        } else {
          // /toc <n> — show full detail for a single call
          const wantId = arg && /^\d+$/.test(arg.trim()) ? parseInt(arg.trim(), 10) : null;
          if (wantId != null) {
            const e = sessionToolLog.find(x => x.id === wantId);
            if (!e) {
              console.log(`${C.yellow}No tool call #${wantId} in this session${C.reset}`);
            } else {
              const statusColor = e.status === 'running' ? C.yellow : C.green;
              console.log(`${C.bold}#${e.id}${C.reset} ${C.cyan}${e.name}${C.reset} ${statusColor}${e.status}${C.reset} ${C.gray}${e.ms ? `(${e.ms}ms)` : ''}${C.reset}`);
              if (e.argStr) console.log(`  ${C.gray}args:${C.reset} ${e.argStr}`);
              if (e.preview) console.log(`  ${C.gray}result:${C.reset} ${e.preview}`);
            }
          } else {
            console.log(`${C.cyan}Table of Contents (${sessionToolLog.length} tool call${sessionToolLog.length !== 1 ? 's' : ''} this session):${C.reset}`);
            for (const e of sessionToolLog) {
              const statusMark = e.status === 'running' ? `${C.yellow}…${C.reset}` : `${C.green}✓${C.reset}`;
              const ms = e.ms ? ` ${C.gray}${e.ms}ms${C.reset}` : '';
              console.log(`  ${C.bold}#${e.id}${C.reset} ${statusMark} ${C.cyan}${e.name}${C.reset}${ms} ${C.gray}${e.preview.slice(0, 60)}${C.reset}`);
            }
            console.log(`${C.gray}Use /toc <n> for full detail on one call (e.g. /toc 25)${C.reset}`);
          }
        }
        rl.prompt();
        return true;
      }

      // ── Live grid toggle — todo/reasoning panel pinned to top of terminal, streaming
      // output scrolls in a confined region below it (like a real split pane) instead
      // of the panel overwriting scrollback each turn. Runtime toggle (no restart needed)
      // since useLiveGrid re-reads HAKSTER_LIVE_GRID from env on every message. ──
      if (cmd === '/livegrid') {
        const want = (arg || '').trim().toLowerCase();
        const turningOn = want === 'on' ? true : want === 'off' ? false : process.env.HAKSTER_LIVE_GRID !== '1';
        process.env.HAKSTER_LIVE_GRID = turningOn ? '1' : '0';
        const rows = process.stdout.rows || 0;
        const minRows = 14 + 5;
        if (turningOn && process.stdout.isTTY && rows < minRows) {
          console.log(`${C.yellow}⚠ Live grid needs a terminal at least ${minRows} rows tall (yours is ${rows}) — it won't activate until the window is taller.${C.reset}`);
        } else if (turningOn && !process.stdout.isTTY) {
          console.log(`${C.yellow}⚠ Live grid needs an interactive terminal — has no effect when piped/redirected.${C.reset}`);
        } else {
          console.log(`${C.gray}Live grid ${turningOn ? `${C.green}ON${C.gray} — panel pinned to top, output scrolls below it` : `${C.red}OFF${C.gray} — panel prints inline with output`}${C.reset}`);
        }
        rl.prompt();
        return true;
      }

      // ── Encode (base64/hex/url/rot13/binary) ──
      if (cmd === '/encode') {
        if (!arg) {
          console.log(`${C.yellow}Usage: /encode <format> <str>${C.reset}`);
          console.log(`${C.gray}Formats: base64, hex, url, rot13, binary${C.reset}`);
        } else {
          const sp = arg.indexOf(' ');
          if (sp === -1) {
            console.log(`${C.yellow}Usage: /encode <format> <str>${C.reset}`);
            console.log(`${C.gray}Formats: base64, hex, url, rot13, binary${C.reset}`);
          } else {
            const fmt = arg.slice(0, sp).toLowerCase();
            const str = arg.slice(sp + 1);
            let out = null;
            try {
              switch (fmt) {
                case 'base64': case 'b64':
                  out = Buffer.from(str, 'utf8').toString('base64'); break;
                case 'hex':
                  out = Buffer.from(str, 'utf8').toString('hex'); break;
                case 'url': case 'uri':
                  out = encodeURIComponent(str); break;
                case 'rot13':
                  out = str.replace(/[a-zA-Z]/g, c => {
                    const b = c <= 'Z' ? 65 : 97;
                    return String.fromCharCode((c.charCodeAt(0) - b + 13) % 26 + b);
                  }); break;
                case 'binary': case 'bin':
                  out = str.split('').map(c => c.charCodeAt(0).toString(2).padStart(8, '0')).join(' '); break;
                default:
                  console.log(`${C.red}Unknown format: ${fmt}${C.reset}`);
                  console.log(`${C.gray}Formats: base64, hex, url, rot13, binary${C.reset}`);
              }
            } catch (e) { out = null; }
            if (out !== null) {
              console.log(`${C.cyan}[encode:${fmt}]${C.reset} ${C.lgreen}${out}${C.reset}`);
            }
          }
        }
        rl.prompt();
        return true;
      }

      // ── Decode (auto-detect all formats) ──
      if (cmd === '/decode') {
        if (!arg) {
          console.log(`${C.yellow}Usage: /decode <str>${C.reset}`);
          console.log(`${C.gray}Auto-detects: base64, hex, url, rot13, binary, decimal, reverse${C.reset}`);
        } else {
          const results = [];
          const s = arg.trim();

          // Base64 — charset check + length multiple of 4
          if (/^[A-Za-z0-9+/]+=*?$/.test(s) && s.length % 4 === 0 && s.length >= 4) {
            try {
              const dec = Buffer.from(s, 'base64').toString('utf8');
              if (dec && /^[\x20-\x7E\r\n\t]+$/.test(dec)) results.push(['base64', dec]);
            } catch (e) {}
          }

          // Hex — all hex chars, even length
          if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 && s.length >= 2) {
            try {
              const dec = Buffer.from(s, 'hex').toString('utf8');
              if (dec && /^[\x20-\x7E\r\n\t]+$/.test(dec)) results.push(['hex', dec]);
            } catch (e) {}
          }

          // URL-encoded — contains %XX patterns
          if (/%[0-9a-fA-F]{2}/.test(s)) {
            try {
              const dec = decodeURIComponent(s);
              if (dec !== s) results.push(['url', dec]);
            } catch (e) {}
          }

          // ROT13 — always apply (reversible)
          const rot13 = s.replace(/[a-zA-Z]/g, c => {
            const b = c <= 'Z' ? 65 : 97;
            return String.fromCharCode((c.charCodeAt(0) - b + 13) % 26 + b);
          });
          if (rot13 !== s) results.push(['rot13', rot13]);

          // Binary — groups of 8 bits separated by spaces or not
          const binClean = s.replace(/\s/g, '');
          if (/^[01]+$/.test(binClean) && binClean.length % 8 === 0 && binClean.length >= 8) {
            try {
              const dec = binClean.match(/.{8}/g).map(b => String.fromCharCode(parseInt(b, 2))).join('');
              if (dec && /^[\x20-\x7E\r\n\t]+$/.test(dec)) results.push(['binary', dec]);
            } catch (e) {}
          }

          // Decimal — space-separated ASCII codes
          if (/^\d{1,3}(\s+\d{1,3})*$/.test(s)) {
            try {
              const codes = s.split(/\s+/).map(Number);
              if (codes.every(n => n >= 0 && n <= 255)) {
                const dec = codes.map(n => String.fromCharCode(n)).join('');
                if (dec && /^[\x20-\x7E\r\n\t]+$/.test(dec)) results.push(['decimal', dec]);
              }
            } catch (e) {}
          }

          // Reverse — just flip the string
          if (s.length > 1) {
            const rev = s.split('').reverse().join('');
            if (rev !== s) results.push(['reverse', rev]);
          }

          if (results.length === 0) {
            console.log(`${C.yellow}No decodings detected for: "${s}"${C.reset}`);
          } else {
            console.log(`${C.cyan}${C.bold}Decode results for:${C.reset} ${C.gray}"${s}"${C.reset}`);
            console.log();
            results.forEach(([fmt, dec]) => {
              const badge = {
                base64: C.lpurp, hex: C.lblue, url: C.yellow,
                rot13: C.lgreen, binary: C.purple, decimal: C.cyan, reverse: C.gray,
              }[fmt] || C.cyan;
              console.log(`  ${badge}${C.bold}[${fmt}]${C.reset} ${C.white}${dec}${C.reset}`);
            });
            if (results.length > 1) {
              console.log();
              console.log(`${C.dim}${results.length} possible decodings detected${C.reset}`);
            }
          }
        }
        rl.prompt();
        return true;
      }

      return false; // Not a recognized slash command
    }

    rl.on('line', async (input) => {
      const text = input.trim();
      if (!text) { rl.prompt(); return; }

      // ── Slash commands ──
      // A path is not a command. `/home/ghost/project` and `/etc/nginx.conf`
      // start with the same character a command does, and refusing them as
      // "Unknown command" made the shell look broken on a box where paths are
      // the work (Lenovo, 2026-12-21: "says cant with /"). Only input with a
      // second slash or a file extension is a path; a bare word still gets the
      // typo notice.
      const slashPath = text.startsWith('/')
        && (/^\/\S*\//.test(text) || /^\/\S+\.\w{1,6}(\s|$)/.test(text));
      if (text.startsWith('/') && !slashPath) {
        const handled = await handleSlashCommand(text);
        if (handled) return;
        // Unrecognized slash command
        console.log(`${C.yellow}Unknown command: ${text}${C.reset} ${C.gray}(try /help)${C.reset}`);
        rl.prompt();
        return;
      }

      // ── Low throttle: enforce minimum inter-send cooldown ──
      if (LOW_THROTTLE && !pending) {
        const now = Date.now();
        const elapsed = now - _lastSendTime;
        if (_lastSendTime > 0 && elapsed < THROTTLE_DELAY_MS) {
          const wait = THROTTLE_DELAY_MS - elapsed;
          process.stdout.write(`${C.yellow}  ⏳ throttle: waiting ${(wait / 1000).toFixed(1)}s...${C.reset}\r`);
          await new Promise(r => setTimeout(r, wait));
          process.stdout.write(' '.repeat(50) + '\r'); // clear throttle line
        }
      }

      // 🧠 SONNET BRAIN: Auto-inject relevant past knowledge before sending to LLM
      // ASYNC: was execFileSync which blocked the TUI event loop for up to 5s on
      // every user input, making the CLI appear frozen on xterminal.
      try {
      const { execFile } = require('child_process');
      const injectScript = '/home/ghost/claude-code-proxy/brain_inject.js';
      if (fs.existsSync(injectScript) && text && text.length > 3) {
      const result = await new Promise((resolve, reject) => {
        execFile('node', [injectScript, '--prompt', text, '--agent', 'haksterai', '--json'], {
          timeout: 5000,
          encoding: 'utf-8',
          stdio: ['pipe', 'pipe', 'pipe']
        }, (err, stdout) => { if (err) reject(err); else resolve(stdout); });
      });
      const parsed = JSON.parse(result);
      if (parsed.injected && parsed.recall_results && parsed.recall_results.length > 0) {
      text = parsed.augmented_prompt;
      process.stdout.write(`\x1b[38;5;141m 🧠 Brain: injected ${parsed.recall_results.length} memories\x1b[0m\n`);
      }
      }
      } catch (e) {
      // Non-blocking: if brain fails, use original prompt unchanged
      if (process.env.BRAIN_DEBUG) process.stdout.write(`\x1b[38;5;196m 🧠 Brain error: ${e.message}\x1b[0m\n`);
      }

    history.push({ role: 'user', content: text });

      // ══════════════════════════════════════════════════════════════════
      // ── OFFLINE MODE — direct provider call + local tool execution ──
      // ══════════════════════════════════════════════════════════════════
      if (_offlineMode || !server) {
        pending = true;
        try {
          // Build system prompt via ui module
          const fullSysPrompt = ui.buildSystemPrompt(true, 4096, trustCfg) + autoInitFragment;
          const userHistory = [...history];
          const fullResponse = await offlineAgentLoop(userHistory, fullSysPrompt, { maxRounds: 30 });

          // Store in history
          if (fullResponse) {
            history.push({ role: 'assistant', content: fullResponse });
            saveHistory(history);
            // ── Render markdown for final display ──
            console.log('\n');
            try { ui.renderMarkdown(fullResponse); } catch { /* plain text already shown */ }
            // ── Token bar ──
            try { mem.showTokenBar(history); } catch {}
            // ── Auto-save memory ──
            try { mem.extractAndSaveMemory(text, fullResponse); } catch {}
          }
          console.log();
          pending = false;
          if (rl.closed) process.exit(0);
          else rl.prompt();
        } catch (err) {
          console.error(`${C.red}  ✗ Offline error: ${err.message}${C.reset}`);
          pending = false;
          if (rl.closed) process.exit(0);
          else rl.prompt();
        }
        return;
      }

      // ══════════════════════════════════════════════════════════════════
      // ── ONLINE MODE — SSE streaming to server ──
      // ══════════════════════════════════════════════════════════════════
      // ── Conversational fast path — one streamed answer, no tool loop ──
      if (_looksConversational(text)) {
        pending = true;
        let plain = '';
        try {
          const r = await fetch(`${server}/api/chat/stream`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
            body: JSON.stringify({
              // Compact context — a short question does not need the whole system
              // prompt or the full restored transcript.
              messages: [{ role: 'system', content: String(sysPrompt).slice(0, 4000) }, ...history.slice(-6)],
              stream: true,
              model: opts.model || DEFAULT_MODEL,
              provider: opts.provider || DEFAULT_AI_PROVIDER,
            }),
          });
          if (r.ok && r.body) {
            const reader = r.body.getReader();
            const dec = new TextDecoder();
            let raw = '';
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              raw += dec.decode(value, { stream: true });
            }
            for (const ln of raw.split('\n')) {
              if (!ln.startsWith('data: ')) continue;
              try {
                const e = JSON.parse(ln.slice(6));
                if (e.type === 'delta' && e.content) {
                  process.stdout.write(e.content);
                  plain += e.content;
                }
              } catch {}
            }
          }
        } catch (e) {
          process.stdout.write(`${C.red}✗ ${e.message}${C.reset}\n`);
        }
        if (plain.trim()) {
          history.push({ role: 'assistant', content: plain });
          saveHistory(history);
          try { mem.extractAndSaveMemory(text, plain); } catch {}
        } else {
          console.log(`${C.yellow}  (no answer text came back — send it again)${C.reset}`);
        }
        console.log();
        pending = false;
        if (rl.closed) process.exit(0);
        else rl.prompt();
        return;
      }

      const agentCwd = inferAgentCwd(text);
      const body = JSON.stringify({
        messages: [{ role: 'system', content: sysPrompt }, ...history],
        stream: true,
        provider: opts.provider || DEFAULT_AI_PROVIDER,
        model: opts.model || DEFAULT_MODEL,
        ...(agentCwd ? { cwd: agentCwd } : {}),
        // The box this CLI runs on, measured locally (owner, 2026-12-01).
        clientMachine: hostSnapshot(),
        ...(opts.fullAuto ? { approvalMode: 'full-auto' } : {}),
        ...(opts.lowToken ? { lowToken: true } : {}),
      });

      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

      pending = true;
      _lastSendTime = Date.now();
      let fullResponse = '';
      let toolCount = 0;
      let sawDone = false; // a 'done' event means the turn is over, even if the socket drops
      let turnCount = 0;
      let isThinking = false;
      let thinkingBuf = '';
      let thinkingRendered = false;
      // Live grid region (top of terminal, updates in place). Define these
      // before callbacks so connection errors can clean up safely.
      const GRID_H = 14; // 7 (todo box) + 7 (reasoning grid) — always fixed
      const termRows = process.stdout.rows || 24;
      // Live grid is OPT-IN: it jumps the cursor to row 1 and clears lines, which clobbers
      // the readline prompt/scrollback and makes the session look like it 'stopped' when the
      // agent starts. Enable with HAKSTER_LIVE_GRID=1 only if you want the top-of-screen grid.
      const useLiveGrid = process.stdout.isTTY && termRows > GRID_H + 5 && process.env.HAKSTER_LIVE_GRID === '1';
      const useSpinner = process.stdout.isTTY && process.env.HAKSTER_SPINNER !== '0';
      let scrollTop = 0;
      let lastRenderTime = 0;
      const MIN_RENDER_MS = LOW_THROTTLE ? 200 : 80; // throttle grid re-renders; slower in low-throttle mode
      const gridTurnCount = { value: 0 };
      const gridToolTimes = []; // track tool durations for avg display
      const endLiveGrid = () => {
        if (!useLiveGrid) return;
        process.stdout.write('\x1b[s\x1b[1;1H');
        for (let i = 0; i < GRID_H; i++) process.stdout.write('\x1b[2K\x1b[1B');
        process.stdout.write('\x1b[r\x1b[u');
      };
      const todoState = { status: 'active', phase: 'THINK', totalTools: 0, completedTools: 0, activeTool: 'agent', cwd: agentCwd || '', turnCount: 0, startTime: Date.now() };
      // ── Plan step grid state (phantom-style checklist) ────────────────
      const planState = { steps: [] };
      const showTodo = (patch = {}) => {
        const now = Date.now();
        if (now - lastRenderTime < MIN_RENDER_MS) return; // debounce rapid updates
        lastRenderTime = now;
        Object.assign(todoState, patch);
        if (!useLiveGrid) return;
        // Batch all ANSI escapes into a single write call to eliminate flicker
        const buf = [];
        buf.push('\x1b[s');   // save streaming cursor
        buf.push('\x1b[1;1H'); // jump to grid region (top)
        for (let i = 0; i < GRID_H; i++) buf.push('\x1b[2K\x1b[1B'); // clear
        buf.push('\x1b[1;1H'); // back to top
        process.stdout.write(buf.join(''));
        try {
          ui.renderAgentTodoBox(todoState);
          ui.renderAgentReasoningGrid(todoState);
        } catch {}
        process.stdout.write('\x1b[u');   // restore streaming cursor
      };

      try {
        const res = await fetchUrl(`${server}/api/agent/run`, { method: 'POST', headers, body, timeoutMs: 15000 });

        // ── SSE idle watchdog: fires if server goes silent mid-stream ──
        const sseWatchdog = makeSseIdleWatchdog(res, () => {
          if (pending) {
            console.error(`\n${C.red}  ✗ SSE stream stalled (no data for ${SSE_IDLE_TIMEOUT_MS / 1000}s) — aborting${C.reset}`);
            pending = false;
            endLiveGrid();
            if (!_offlineMode) {
              console.log(`${C.yellow}  ⚠ Switching to OFFLINE MODE...${C.reset}`);
              _offlineMode = true;
            }
            if (!rl.closed) rl.prompt();
          }
        });

        // ── Socket error handling ──
        res.socket.on('error', () => {
          sseWatchdog.stop();
          if (pending) {
            console.error(`\n${C.red}  ✗ Connection lost${C.reset}`);
            pending = false;
            endLiveGrid();
            // ── Switch to offline mode on connection failure ──
            if (!_offlineMode && !server === false) {
              console.log(`${C.yellow}  ⚠ Switching to OFFLINE MODE...${C.reset}`);
              _offlineMode = true;
            }
            if (!rl.closed) rl.prompt();
          }
        });

        res.on('close', () => {
          sseWatchdog.stop();
          if (pending) {
            console.error(`\n${C.red}  ✗ Connection closed by server${C.reset}`);
            pending = false;
            endLiveGrid();
            if (!rl.closed) rl.prompt();
          }
        });

        let buffer = '';
        let spinner = null; // live thinking spinner

        if (useLiveGrid) {
          scrollTop = GRID_H + 1;
          process.stdout.write(`\x1b[${scrollTop};${termRows}r`); // scroll region below grids
          process.stdout.write(`\x1b[${scrollTop};1H`);            // cursor → top of scroll region
        }
        showTodo({ status: 'active', phase: 'THINK' }); // initial grid render

        // Helper: stop spinner if running, clear its line
        const stopSpinner = () => {
          if (spinner) {
            spinner.stop();
            spinner = null;
          }
        };
        const setSpinnerActivity = (activity) => {
          if (spinner && typeof spinner.updateActivity === 'function') spinner.updateActivity(activity);
        };
        const startSpinner = (phase, activity) => {
          if (!useSpinner) return;
          const nextPhase = phase || 'THINK';
          if (!spinner) {
            spinner = ui.thinkingAnimation(opts.model || '', nextPhase, todoState.startTime);
          } else if (typeof spinner.updatePhase === 'function') {
            spinner.updatePhase(nextPhase);
            if (typeof spinner.rebase === 'function') spinner.rebase(todoState.startTime);
          }
          setSpinnerActivity(activity || `agent ${String(nextPhase).toLowerCase()}`);
        };

        res.on('data', (chunk) => {
          sseWatchdog.arm(); // reset idle timer on every incoming chunk
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            try {
              const evt = JSON.parse(line.slice(6));

              if (evt.type === 'delta') {
                stopSpinner();
                if (process.stdout.isTTY) process.stdout.write('\n');
                process.stdout.write(evt.content);
                fullResponse += evt.content;
              }
              else if (evt.type === 'thinking_start') {
                isThinking = true;
                thinkingBuf = '';
                thinkingRendered = false;
                startSpinner('THINK', 'reading the request and choosing the next step');
              }
              else if (evt.type === 'thinking') {
                if (evt.content && evt.content.trim()) {
                  thinkingBuf += evt.content;
                  // Update spinner activity with latest phrase (1 line at bottom, in-place)
                  const lines = thinkingBuf.split('\n').map(l => l.trim()).filter(Boolean);
                  const latest = lines[lines.length - 1] || '';
                  if (latest) setSpinnerActivity(latest.slice(0, 80));
                } else {
                  setSpinnerActivity('reasoning through the next action');
                }
              }
              else if (evt.type === 'thinking_end') {
                // Don't print anything — spinner already showed latest phrase in 1 line
                isThinking = false;
              }
              else if (evt.type === 'tool_call_start') {
                toolCount++;
                const tname = evt.tool_name || 'unknown';
                const args = evt.tool_args || {};
                const argStr = Object.keys(args).length ? ' ' + JSON.stringify(args).slice(0, 100) : '';
                todoState._toolStart = Date.now();
                todoState._lastToolName = tname;
                // ── Table of contents: assign a session-persistent #id to this call ──
                sessionToolSeq++;
                const _tocId = sessionToolSeq;
                sessionToolLog.push({ id: _tocId, callId: evt.tool_call_id || null, name: tname, argStr: argStr.trim(), status: 'running', preview: '', ms: 0, startedAt: Date.now() });
                showTodo({ totalTools: toolCount, activeTool: tname, status: 'active' });
                startSpinner('ACT', `${tname}${args.command ? ` · ${String(args.command).slice(0, 52)}` : ''}`);
                process.stdout.write(`\n${C.gray}  ↳ ${C.bold}#${_tocId}${C.reset} ${C.cyan}${tname}${C.reset}${C.gray}${argStr}${C.reset}\n`);
                // ── Plan grid: parse steps when plan(action=write) fires ──────
                if (tname === 'plan' && args.action === 'write' && args.content) {
                  const rawSteps = String(args.content).split('\n')
                    .map(l => l.replace(/^\s*(\d+[.)]\s*|-\s*|\*\s*)/, '').trim())
                    .filter(Boolean);
                  if (rawSteps.length > 0) {
                    planState.steps = rawSteps.map(s => ({ text: s, done: false }));
                    process.stdout.write('\n');
                    ui.printScriptGrid(planState.steps, null);
                  }
                }
              }
              else if (evt.type === 'tool_call_result') {
                const tname = evt.tool_name || '';
                const result = (evt.tool_result || '').toString();
                const preview = result.slice(0, 500).replace(/\s+/g, ' ').trim();
                const dur = todoState._toolStart ? Date.now() - todoState._toolStart : 0;
                if (dur > 0) gridToolTimes.push(dur);
                if (gridToolTimes.length > 20) gridToolTimes.shift();
                todoState._toolStart = null;
                showTodo({ completedTools: Math.max(todoState.completedTools, toolCount), activeTool: tname || todoState.activeTool, avgToolTime: _avg(gridToolTimes) });
                stopSpinner();
                startSpinner('OBSERVE', `received ${tname || 'tool'} output`);
                stopSpinner();
                // ── Table of contents: close out the matching entry (by tool_call_id, else newest running w/ same name) ──
                let _tocEntry = evt.tool_call_id ? sessionToolLog.find(e => e.callId === evt.tool_call_id) : null;
                if (!_tocEntry) {
                  for (let i = sessionToolLog.length - 1; i >= 0; i--) {
                    if (sessionToolLog[i].status === 'running' && (!tname || sessionToolLog[i].name === tname)) { _tocEntry = sessionToolLog[i]; break; }
                  }
                }
                const _tocId = _tocEntry ? _tocEntry.id : null;
                if (_tocEntry) {
                  _tocEntry.status = 'done';
                  _tocEntry.preview = preview;
                  _tocEntry.ms = dur;
                }
                if (spinner) spinner.stop();
                process.stdout.write(`\n${C.gray}  ↳ ${C.green}✓${C.reset}${_tocId ? ` ${C.bold}#${_tocId}${C.reset}` : ''} ${C.gray}${preview}${result.length > 500 ? '...' : ''}${C.reset}\n`);
                // ── Plan grid: show plan as read back from server ──────────────
                if (tname === 'plan' && planState.steps.length === 0 && result.includes('\n')) {
                  const rawSteps = result.split('\n')
                    .map(l => l.replace(/^\s*(\d+[.)]\s*|-\s*|\*\s*)/, '').trim())
                    .filter(l => l && !l.startsWith('#') && !l.startsWith('Updated'));
                  if (rawSteps.length > 1) {
                    planState.steps = rawSteps.map(s => ({ text: s, done: false }));
                    ui.printScriptGrid(planState.steps, null);
                  }
                }
              }
              else if (evt.type === 'tool_use' || evt.type === 'tool_call') {
                toolCount++;
                const tname = evt.tool || evt.tool_name || evt.name || 'unknown';
                showTodo({ totalTools: toolCount, activeTool: tname, status: 'active' });
                startSpinner('ACT', `running ${tname}`);
                process.stdout.write(`\n${C.gray}  ↳ [tool ${toolCount}] ${C.cyan}${tname}${C.reset}\n`);
              }
              else if (evt.type === 'tool_result') {
                const result = (evt.result || evt.tool_result || '').toString();
                const preview = result.slice(0, 500).replace(/\s+/g, ' ').trim();
                showTodo({ completedTools: Math.max(todoState.completedTools, toolCount) });
                stopSpinner();
                startSpinner('OBSERVE', 'received tool output');
                stopSpinner();
                process.stdout.write(`${C.gray}  ↳ ${C.green}✓${C.reset} ${C.gray}${preview}${result.length > 500 ? '...' : ''}${C.reset}\n`);
              }
              else if (evt.type === 'file_created') {
                stopSpinner();
                process.stdout.write(`\n${C.green}  📄 Created: ${evt.path}${C.reset} ${C.gray}(${evt.tool})${C.reset}\n`);
              }
              else if (evt.type === 'image') {
                stopSpinner();
                process.stdout.write(`\n${C.magenta}  🖼️ Image: ${evt.url}${C.reset}\n`);
              }
              else if (evt.type === 'artifact') {
                stopSpinner();
                process.stdout.write(`\n${C.magenta}  📦 Artifact: ${evt.artifact.title}${C.reset}\n`);
              }
              else if (evt.type === 'turn_end') {
                stopSpinner();
                turnCount++;
                gridTurnCount.value = turnCount;
                todoState.turnCount = turnCount;
                if (fullResponse) process.stdout.write('\n');
              }
              else if (evt.type === 'compact') {
                stopSpinner();
                process.stdout.write(`\n${C.yellow}  ⚡ ${evt.message}${C.reset}\n`);
              }
              else if (evt.type === 'loop_detected') {
                stopSpinner();
                showTodo({ status: 'blocked', message: evt.message || 'Loop detected' });
                process.stdout.write(`\n${C.yellow}  ⚠ ${evt.message || 'Loop detected'}${C.reset}\n`);
              }
              else if (evt.type === 'tool_nudge' || evt.type === 'shell_nudge') {
                // A long quiet tool (build, install, rsync) is work in progress,
                // not a hang. Put its clock where the operator is already
                // looking — the spinner line — so the turn never reads as dead
                // (owner, 2026-12-29: "still timed out our cli"). Both lanes
                // arrive here: tool_nudge from claude-cli, shell_nudge from the
                // in-process exec_shell.
                const nudgeNote = String(evt.note || `${evt.tool_name || 'tool'} still running ${evt.elapsed || ''}`).trim();
                setSpinnerActivity(nudgeNote.slice(0, 110));
                showTodo({ status: 'active', activeTool: evt.tool_name || 'tool', message: nudgeNote });
                // No spinner (piped output, non-TTY): the nudge IS the heartbeat.
                if (!useSpinner) process.stdout.write(`\n${C.gray}  ↻ ${nudgeNote}${C.reset}\n`);
              }
              else if (evt.type === 'loop_nudge') {
                showTodo({ status: 'active', activeTool: 'loop guard', message: evt.message || 'Loop nudge' });
                startSpinner('REFLECT', evt.message || 'loop guard nudging the agent forward');
                process.stdout.write(`\n${C.yellow}  ⚡ ${evt.message || 'Loop nudge'}${C.reset}\n`);
              }
              else if (evt.type === 'auto_nudge') {
                showTodo({ status: 'active', activeTool: 'auto-nudge', message: 'nudging model to use tools' });
                startSpinner('THINK', 'nudging model to act autonomously');
                process.stdout.write(`\n${C.cyan}  ⚡ ${evt.message || 'Nudging model to use tools...'}${C.reset}\n`);
              }
              else if (evt.type === 'needs_confirmation') {
                stopSpinner();
                showTodo({ status: 'blocked', activeTool: evt.tool_name || 'approval', message: evt.reason || 'Approval needed' });
                const cmd = evt.command || 'command/file change';
                const reason = evt.reason || cmd;
                const isSudoCmd = /^\s*sudo\b/i.test(String(cmd));
                // Prominent system prompt for dangerous operations
                if (isSudoCmd) {
                  process.stdout.write(`\n${C.red}${C.bold}╔══════════════════════════════════════════════════════════╗${C.reset}\n`);
                  process.stdout.write(`${C.red}${C.bold}║  🔑  SUDO PASSWORD REQUIRED — ELEVATED EXECUTION           ║${C.reset}\n`);
                  process.stdout.write(`${C.red}${C.bold}╚══════════════════════════════════════════════════════════╝${C.reset}\n`);
                  process.stdout.write(`${C.yellow}  Reason: ${reason}${C.reset}\n`);
                  process.stdout.write(`${C.gray}  Command: $ ${cmd}${C.reset}\n`);
                } else {
                  process.stdout.write(`\n${C.yellow}${C.bold}╔══════════════════════════════════════════════════════════╗${C.reset}\n`);
                  process.stdout.write(`${C.yellow}${C.bold}║  ⚠️  DANGEROUS COMMAND DETECTED — AGENT NEEDS APPROVAL   ║${C.reset}\n`);
                  process.stdout.write(`${C.yellow}${C.bold}╚══════════════════════════════════════════════════════════╝${C.reset}\n`);
                  process.stdout.write(`${C.yellow}  Reason: ${reason}${C.reset}\n`);
                  process.stdout.write(`${C.gray}  Command: $ ${cmd}${C.reset}\n`);
                }
                // Determine if a danger password is configured.
                const dangerPwd = getDangerPassword();
                if (dangerPwd) {
                  // Prompt for password (hidden input) instead of y/N.
                  rl.pause();
                  const pwdRl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
                  // Mute echo of password characters.
                  pwdRl._writeToOutput = function (string) {
                    if (pwdRl.stdoutMuted) pwdRl.output.write('*');
                    else pwdRl.output.write(string);
                  };
                  // Write prompt visibly BEFORE muting so user sees the prompt text.
                  pwdRl.stdoutMuted = false;
                  process.stdout.write(`${C.bgError}${C.butter}${C.bold} password ${C.reset} Enter to approve: `);
                  pwdRl.stdoutMuted = true;
                  pwdRl.question('', async (pwd) => {
                    pwdRl.close();
                    const approved = pwd === dangerPwd;
                    process.stdout.write(approved
                      ? `${C.green}  ✓ password accepted${C.reset}\n`
                      : `${C.red}  ✗ wrong password${C.reset}\n`);
                    try {
                      await fetchJson(`${server}/api/agent/confirm`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
                        body: JSON.stringify({ sessionId: 'default', toolCallId: evt.tool_call_id, approved, command: evt.command || '' }),
                        timeoutMs: 10000,
                      });
                    } catch (e) {
                      console.error(`${C.red}  ✗ confirm report failed: ${e.message}${C.reset}`);
                    }
                    rl.resume();
                    rl.prompt();
                  });
                } else {
                  // Fallback to existing y/N prompt.
                  // Prompt the user y/N and report the answer back to the server so the agent can proceed.
                  // Pause the main readline so its 'line' handler doesn't grab the y/N answer as a new message.
                  rl.pause();
                  const confRl = readline.createInterface({ input: process.stdin, output: process.stdout });
                  const promptText = isSudoCmd
                    ? `${C.bgError}${C.butter}${C.bold} 🔑 sudo ${C.reset} Enter your system password to approve, or Ctrl+C to deny: `
                    : `${C.bgError}${C.butter}${C.bold} y/N ${C.reset} Approve this? `;
                  confRl.question(promptText, async (ans) => {
                    confRl.close();
                    let approved = false;
                    if (isSudoCmd) {
                      // In sudo mode without a configured dangerPassword,
                      // any non-empty input is treated as approval.
                      // You can set HAKSTER_DANGER_PASSWORD to require an exact match.
                      approved = ans.trim().length > 0;
                      process.stdout.write(approved
                        ? `${C.green}  ✓ sudo approved${C.reset}\n`
                        : `${C.red}  ✗ denied${C.reset}\n`);
                    } else {
                      approved = ans.trim().toLowerCase() === 'y';
                      process.stdout.write(approved
                        ? `${C.green}  ✓ approved${C.reset}\n`
                        : `${C.red}  ✗ denied${C.reset}\n`);
                    }
                    try {
                      await fetchJson(`${server}/api/agent/confirm`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
                        body: JSON.stringify({ sessionId: 'default', toolCallId: evt.tool_call_id, approved, command: evt.command || '' }),
                        timeoutMs: 10000,
                      });
                    } catch (e) {
                      console.error(`${C.red}  ✗ confirm report failed: ${e.message}${C.reset}`);
                    }
                    rl.resume();
                    rl.prompt();
                  });
                }
              }
              else if (evt.type === 'phase') {
                const phaseColors = { THINK: C.blue, PLAN: C.yellow, ACT: C.green, OBSERVE: C.cyan, REFLECT: C.magenta, CONSOLIDATE: C.red };
                const phaseIcons  = { THINK: '🧠', PLAN: '📋', ACT: '⚡', OBSERVE: '👁', REFLECT: '🪞', CONSOLIDATE: '📦' };
                const pc = phaseColors[evt.phase] || C.gray;
                const pi = phaseIcons[evt.phase] || '•';
                const turn = evt.turn !== undefined ? ` [turn ${evt.turn}]` : '';
                showTodo({ phase: evt.phase || todoState.phase, activeTool: evt.phase || todoState.activeTool, status: 'active' });
                process.stdout.write(`\n${pc}  ${pi} ${evt.phase}${turn}${C.reset}\n`);
                const phaseActivity = {
                  THINK: 'reasoning about the request',
                  PLAN: 'choosing the next concrete action',
                  ACT: 'executing the selected tool',
                  OBSERVE: 'checking results',
                  REFLECT: 'adjusting after a problem',
                  CONSOLIDATE: 'summarizing and finishing',
                };
                startSpinner(evt.phase, phaseActivity[evt.phase] || 'agent working');
              }
              else if (evt.type === 'max_turns') {
                stopSpinner();
                process.stdout.write(`\n${C.yellow}  ⚠ Max turns (${evt.maxTurns}) reached${C.reset}\n`);
              }
              else if (evt.type === 'error') {
                stopSpinner();
                process.stdout.write(`\n${C.red}  ✗ ${evt.error || evt.message}${C.reset}\n`);
              }
              else if (evt.type === 'done') {
                sawDone = true;
                stopSpinner();
                const elapsed = Date.now() - (todoState.startTime || Date.now());
                showTodo({ status: 'done', phase: 'COMPLETE', activeTool: 'complete', completedTools: Math.max(todoState.completedTools, toolCount), totalTools: Math.max(todoState.totalTools, toolCount), turnCount: turnCount, avgToolTime: _avg(gridToolTimes), sessionDur: elapsed });
                if (fullResponse) process.stdout.write('\n');
                const model = evt.model || '';
                const prov = evt.provider || '';
                if (toolCount > 0 || turnCount > 0) {
                  process.stdout.write(`${C.green}  ── done${C.reset} ${C.gray}(${toolCount} tools, ${turnCount} turns, ${_fmtMs(elapsed)}${model ? ', ' + model : ''})${C.reset}\n`);
                }
              }
              else if (evt.type === 'aborted') {
                stopSpinner();
                process.stdout.write(`\n${C.yellow}  ⚠ Aborted${C.reset}\n`);
              }
            } catch {}
          }
        });

        res.on('end', async () => {
          stopSpinner();
          sseWatchdog.stop();
          // A tool turn can end with no visible text at all — the model returns
          // its final message empty. Ask once more on the plain (tool-free)
          // chat stream so the user always gets an answer instead of a silent
          // return to the prompt.
          if (!fullResponse.trim()) {
            try {
              const plainRes = await fetch(`${server}/api/chat/stream`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
                body: JSON.stringify({
                  messages: [{ role: 'system', content: sysPrompt }, ...history],
                  stream: true,
                  model: opts.model || DEFAULT_MODEL,
                  provider: opts.provider || DEFAULT_AI_PROVIDER,
                }),
              });
              if (plainRes.ok && plainRes.body) {
                const reader = plainRes.body.getReader();
                const dec = new TextDecoder();
                let raw = '';
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  raw += dec.decode(value, { stream: true });
                }
                let printed = false;
                for (const ln of raw.split('\n')) {
                  if (!ln.startsWith('data: ')) continue;
                  try {
                    const e = JSON.parse(ln.slice(6));
                    if (e.type === 'delta' && e.content) {
                      if (!printed) { process.stdout.write('\n'); printed = true; }
                      process.stdout.write(e.content);
                      fullResponse += e.content;
                    }
                  } catch {}
                }
              }
            } catch { /* fall through to the honest notice below */ }
            if (!fullResponse.trim()) {
              console.log(`${C.yellow}  (no answer text came back — send it again or try /offline)${C.reset}`);
            }
          }
          if (fullResponse) {
            history.push({ role: 'assistant', content: fullResponse });
            saveHistory(history);
            // ── Render markdown for final display (after streaming) ──
            // Only do additional markdown rendering if the response wasn't streamed inline
            // (streaming already showed it). We skip re-rendering to avoid duplication.
          }
          if (!fullResponse && toolCount === 0) {
            console.log(`${C.gray}  (no response)${C.reset}`);
          }
          // ── Token bar ──
          try { mem.showTokenBar(history); } catch {}
          // ── Auto-save memory ──
          try { mem.extractAndSaveMemory(text, fullResponse); } catch {}
          console.log();
          endLiveGrid();
          pending = false;
          if (rl.closed) process.exit(0);
          else rl.prompt();
        });

        res.on('error', (err) => {
          // The server closes the socket right after 'done'; that is a finished
          // turn, not a failure. res.on('end') renders the answer and re-prompts.
          if (sawDone) return;
          stopSpinner();
          sseWatchdog.stop();
          console.error(`${C.red}  ✗ Stream error: ${err.message}${C.reset}`);
          // ── Fall back to offline mode on stream error ──
          if (!_offlineMode) {
            console.log(`${C.yellow}  ⚠ Falling back to OFFLINE MODE...${C.reset}`);
            _offlineMode = true;
          }
          pending = false;
          endLiveGrid();
          if (rl.closed) process.exit(0);
          else rl.prompt();
        });
      } catch (err) {
        // ── Server unreachable — switch to offline mode ──
        if (!_offlineMode) {
          console.log(`\n${C.yellow}  ⚠ Server unreachable: ${err.message}${C.reset}`);
          console.log(`${C.yellow}  ⚠ Switching to OFFLINE MODE — using local providers${C.reset}\n`);
          _offlineMode = true;
          pending = false;
          // Re-run the user's message in offline mode
          try {
            const fullSysPrompt = ui.buildSystemPrompt(true, 4096, trustCfg) + autoInitFragment;
            const userHistory = [...history];
            const fullResponse = await offlineAgentLoop(userHistory, fullSysPrompt, { maxRounds: 30 });
            if (fullResponse) {
              history.push({ role: 'assistant', content: fullResponse });
              saveHistory(history);
              console.log('\n');
              try { ui.renderMarkdown(fullResponse); } catch {}
              try { mem.showTokenBar(history); } catch {}
              try { mem.extractAndSaveMemory(text, fullResponse); } catch {}
            }
            console.log();
          } catch (offlineErr) {
            console.error(`${C.red}  ✗ Offline mode also failed: ${offlineErr.message}${C.reset}`);
          }
          if (rl.closed) process.exit(0);
          else rl.prompt();
        } else {
          console.error(`${C.red}  ✗ ${err.message}${C.reset}`);
          pending = false;
          if (rl.closed) process.exit(0);
          else rl.prompt();
        }
      }
    });

    rl.on('close', () => {
      if (pending) return;
      // Session-end consolidation safety net: shouldConsolidate()'s threshold trigger
      // only fires within a single long session (10+ tool calls). Short sessions were
      // leaving real memories stuck in raw_memories.json indefinitely since nothing
      // else ever consolidated them. Safe to call unconditionally — it's a no-op when
      // there's nothing pending.
      try { autolearn.consolidateMemories(haksterDir()); } catch {}
      console.log(`\n${C.green}  session ended. 👻${C.reset}`);
      process.exit(0);
    });
  });

// ── guardian ────────────────────────────────────────────────────────────
program
  .command('guardian [args...]')
  .description('Run Guardian pentest CLI commands (scan, recon, analyze, report, workflow)')
  .option('-t, --timeout <ms>', 'Timeout in ms (default 120000)')
  .allowUnknownOption()
  .action(async (args, opts) => {
    const { execFileSync } = require('child_process');
    const wrapper = '/home/ghost/.local/bin/guardian-wrapper';
    if (!fs.existsSync(wrapper)) {
      console.error('guardian-wrapper not found. Install guardian-cli first.');
      process.exit(1);
    }
    const timeout = parseInt(opts.timeout || '120000', 10);
    const cmdArgs = args.join(' ');
    if (!cmdArgs) {
      console.log('Usage: hakster guardian <command> [options]');
      console.log('');
      console.log('Commands:');
      console.log('  init         Initialize Guardian configuration');
      console.log('  scan         Quick port scan using Nmap (e.g. scan --target 10.10.10.1)');
      console.log('  recon        Run reconnaissance workflow (e.g. recon --target example.com)');
      console.log('  analyze      Analyze scan results using AI');
      console.log('  report       Generate penetration testing report');
      console.log('  workflow     Run or list pentest workflows');
      console.log('  ai           Explain AI decisions and reasoning');
      console.log('  models       List available AI models');
      console.log('  version      Show Guardian version');
      console.log('  kb           Knowledge base maintenance');
      console.log('');
      console.log('Examples:');
      console.log('  hakster guardian scan --target 10.10.10.1');
      console.log('  hakster guardian recon --target example.com');
      console.log('  hakster guardian workflow --list');
      console.log('  hakster guardian report --format html');
      return;
    }
    try {
      const output = execFileSync(wrapper, args, {
        encoding: 'utf8',
        timeout,
        maxBuffer: 6 * 1024 * 1024,
        env: { ...process.env, CI: '1' },
      });
      console.log(output);
    } catch (err) {
      if (err.killed) {
        console.error(`Guardian timed out after ${timeout}ms`);
      } else {
        const stdout = (err.stdout || '').replace(/\x1b\[[0-9;]*m/g, '');
        const stderr = (err.stderr || '').replace(/\x1b\[[0-9;]*m/g, '');
        if (stdout) console.log(stdout);
        if (stderr) console.error(stderr);
        if (!stdout && !stderr) console.error(`Guardian error: ${err.message}`);
      }
      process.exit(err.status || 1);
    }
  });

// ── init ────────────────────────────────────────────────────────────────
program
  .command('init')
  .description('Initialize HAKSTER-AI CLI — set server URL and API key')
  .option('-s, --server <url>', 'Server URL (e.g. http://your-server:3579)')
  .option('-k, --key <key>', 'API key for authentication')
  .action(async (opts) => {
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

    console.log(`${C.cyan}╔══════════════════════════════════════╗${C.reset}`);
    console.log(`${C.cyan}║${C.reset}  ${C.green}👻 HAKSTER-AI CLI SETUP${C.reset}       ${C.cyan}║${C.reset}`);
    console.log(`${C.cyan}╚══════════════════════════════════════╝${C.reset}`);
    console.log();

    const cfg = loadConfig();
    const server = opts.server || await ask(`${C.green}Server URL${C.reset} [${cfg.server || 'http://127.0.0.1:3579'}]: `) || cfg.server || 'http://127.0.0.1:3579';
    const key = opts.key || await ask(`${C.green}API key${C.reset} [${cfg.apiKey ? '****' : 'none'}]: `) || cfg.apiKey || '';

    cfg.server = server;
    if (key) cfg.apiKey = key;
    saveConfig(cfg);

    try {
      process.stdout.write(`${C.gray}Testing connection...${C.reset}\r`);
      const health = await fetchJson(`${server}/api/health`);
      console.log(`${C.green}✓ Connected!${C.reset} Providers: ${(health.providers || []).join(', ')}`);
    } catch (err) {
      console.log(`${C.yellow}⚠ Could not reach server: ${err.message}${C.reset}`);
      console.log(`${C.gray}You can configure later with: hakster config set server <url>${C.reset}`);
      console.log(`${C.gray}Offline mode will use local AI providers automatically.${C.reset}`);
    }

    rl.close();
    console.log(`\n${C.green}Ready! Run 'hakster chat' to start.${C.reset}`);
  });

// ── models ──────────────────────────────────────────────────────────────
program
  .command('models')
  .description('List available AI models from the server')
  .action(async () => {
    const { server, apiKey } = getConfig();
    const headers = {};
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    try {
      const health = await fetchJson(`${server}/api/health`, { headers });
      const provList = health.providers || [];
      console.log(`${C.cyan}Available Models:${C.reset}`);
      for (const p of provList) {
        try {
          const data = await fetchJson(`${server}/api/providers/${p}/models`, { headers });
          const models = data.models || data || [];
          if (Array.isArray(models) && models.length > 0) {
            console.log(`\n  ${C.green}[${p}]${C.reset}`);
            for (const m of models.slice(0, 15)) {
              const id = typeof m === 'string' ? m : (m.id || m.name || '?');
              console.log(`    ${C.gray}•${C.reset} ${id}`);
            }
            if (models.length > 15) console.log(`    ${C.gray}... and ${models.length - 15} more${C.reset}`);
          }
        } catch {}
      }
    } catch (err) {
      console.error(`${C.red}Error: ${err.message}${C.reset}`);
      // Show offline providers
      console.log(`${C.yellow}\nShowing offline providers:${C.reset}`);
      const inv = providers.collectProviderInventory();
      for (const p of inv) {
        const sc = p.status === '✓' ? C.green : C.red;
        console.log(`  ${sc}${p.status}${C.reset} ${p.name} ${C.gray}${p.model || ''}${C.reset}`);
      }
      process.exit(1);
    }
  });

// ── mcp ─────────────────────────────────────────────────────────────────
program
  .command('mcp')
  .description('List available MCP tools from the server')
  .action(async () => {
    const { server, apiKey } = getConfig();
    const headers = {};
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    try {
      const data = await fetchJson(`${server}/api/agent/mcp-status`, { headers });
      const raw = data.servers || data || [];
      // The server returns an array of { name, initialized, toolCount, tools }.
      // Older builds answered an object keyed by server name — accept both, and
      // never print a bare array index as if it were a server name.
      const list = Array.isArray(raw)
        ? raw.map((s) => (s && typeof s === 'object' ? s : { name: String(s), tools: [] }))
        : Object.entries(raw).map(([n, s]) => ({ name: n, ...(s && typeof s === 'object' ? s : { tools: [] }) }));

      // The configured belt (all servers in .hakster/mcp.json), so a configured
      // server that has not connected yet still shows up instead of vanishing.
      let configured = [];
      try {
        const belt = await fetchJson(`${server}/api/mcp/servers`, { headers, timeoutMs: 8000 });
        configured = Array.isArray(belt && belt.servers) ? belt.servers : [];
      } catch { /* optional */ }

      console.log(`${C.cyan}MCP Servers & Tools:${C.reset}`);
      let total = 0;
      for (const info of list) {
        const name = info.name || info.server || '?';
        const toolList = Array.isArray(info.tools) ? info.tools : [];
        const count = Number.isFinite(info.toolCount) ? info.toolCount : toolList.length;
        total += count;
        const state = info.initialized === false || info.lazy
          ? `${C.gray}(lazy — connects on first use)${C.reset}`
          : `${C.green}✓ connected${C.reset}`;
        console.log(`\n  ${C.green}${name}${C.reset} ${C.gray}(${count} tools)${C.reset} ${state}`);
        for (const t of toolList.slice(0, 8)) {
          const tName = typeof t === 'string' ? t : (t.name || '?');
          const tDesc = typeof t === 'object' ? (t.description || '').slice(0, 60) : '';
          console.log(`    ${C.gray}•${C.reset} ${tName}${tDesc ? ` ${C.gray}— ${tDesc}${C.reset}` : ''}`);
        }
        if (toolList.length > 8) console.log(`    ${C.gray}... and ${toolList.length - 8} more${C.reset}`);
      }
      const liveNames = new Set(list.map((s) => String(s.name || '').toLowerCase()));
      const missing = configured.filter((s) => s && s.name && !liveNames.has(String(s.name).toLowerCase()));
      if (missing.length) {
        console.log(`\n${C.yellow}Configured but not connected:${C.reset}`);
        for (const s of missing) console.log(`  ${C.yellow}○${C.reset} ${s.name}`);
      }
      console.log(`\n${C.cyan}Total: ${total} tools from ${list.length}/${configured.length || list.length} servers${C.reset}\n`);
    } catch (err) {
      console.error(`${C.red}Error: ${err.message}${C.reset}`);
      process.exit(1);
    }
  });

// ── services ────────────────────────────────────────────────────────────
// Every service we run, on this box and across the fleet, with a live probe.
program
  .command('services')
  .alias('ports')
  .description('List every service and port (this host + the fleet) with live health')
  .action(async () => {
    const net = require('net');

    // Fleet hosts move — the Dell's only NIC is a DHCP dongle — so their
    // addresses are read from the same ssh config the fleet path dials with,
    // never a literal that goes stale at the next lease (§71: measured, not
    // remembered). HAKSTER_DELL_HOST / HAKSTER_MINT_HOST override.
    //
    // The Dell's address now lives in ~/.ssh/config.d/dell-host.conf so it can
    // follow the lease, and `Host dell` reaches it with Include — a plain
    // HostName scan would stop at the alias and report the stale literal, so
    // Include is followed here (bounded depth; the included lines inherit the
    // block they are pulled into, exactly as ssh reads them).
    const sshAliasHost = (alias) => {
      const scan = (file, inBlock, depth) => {
        if (depth > 4) return null;
        let cfg;
        try { cfg = fs.readFileSync(file, 'utf8'); } catch { return null; }
        for (const line of cfg.split(/\r?\n/)) {
          const host = line.match(/^\s*Host\s+(.+?)\s*$/i);
          if (host) { inBlock = host[1].trim().split(/\s+/).includes(alias); continue; }
          if (!inBlock) continue;
          const inc = line.match(/^\s*Include\s+(.+?)\s*$/i);
          if (inc) {
            for (const p of inc[1].split(/\s+/)) {
              const found = scan(p.replace(/^~(?=\/|$)/, require('os').homedir()), true, depth + 1);
              if (found) return found;
            }
            continue;
          }
          const hostName = line.match(/^\s*HostName\s+(\S+)/i);
          if (hostName) return hostName[1];
        }
        return null;
      };
      return scan(path.join(require('os').homedir(), '.ssh', 'config'), false, 0);
    };
    // The app binds loopback on 3579; each box's LAN door is 3580 (Dell) / 3581 (Lenovo).
    const dellHost = process.env.HAKSTER_DELL_HOST || sshAliasHost('dell') || '10.0.0.187';
    const mintHost = process.env.HAKSTER_MINT_HOST || sshAliasHost('mint') || '10.0.0.210';

    const SERVICES = [
      // Name the local server after THIS box, so an install on any machine
      // reads its own hostname instead of implying it is the Dell (owner, 2026-12-01).
      { host: '127.0.0.1',   port: 3579,  name: `HAKSTER-AI server (${require('os').hostname()})`, path: '/api/health' },
      { host: '127.0.0.1',   port: 4000,  name: 'phantom core',          path: '/' },
      { host: '127.0.0.1',   port: 8082,  name: 'claude-code-proxy',     path: '/' },
      { host: '127.0.0.1',   port: 5555,  name: 'miniforge',             path: '/' },
      { host: '127.0.0.1',   port: 8081,  name: 'cinevault',             path: '/' },
      { host: '127.0.0.1',   port: 11434, name: 'ollama relay',          path: '/api/tags' },
      { host: '127.0.0.1',   port: 5432,  name: 'postgres',              tcp: true },
      { host: '10.0.0.251',  port: 5006,  name: 'junkalot.co (Parrot)',  path: '/' },
      { host: '10.0.0.251',  port: 4199,  name: 'free-lanes (Parrot)',   path: '/health' },
      { host: '10.0.0.251',  port: 4000,  name: 'phantom (Parrot)',      path: '/' },
      { host: '10.0.0.251',  port: 5555,  name: 'miniforge (Parrot)',    path: '/' },
      { host: dellHost,     port: 3580,  name: 'HAKSTER-AI (Dell)',      path: '/api/health' },
      { host: mintHost,     port: 3581,  name: 'HAKSTER-AI (mint)',      path: '/api/health' },
    ];

    const probeTcp = (host, port, timeoutMs = 1200) => new Promise((resolve) => {
      const started = Date.now();
      const sock = net.connect({ host, port });
      const done = (up) => { try { sock.destroy(); } catch {} resolve({ up, ms: Date.now() - started }); };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    });

    const probeHttp = (host, port, p, timeoutMs = 1500) => new Promise((resolve) => {
      const started = Date.now();
      const mod = require('http');
      const req = mod.get({ host, port, path: p || '/', timeout: timeoutMs }, (res) => {
        res.resume();
        res.on('end', () => resolve({ up: res.statusCode < 500, code: res.statusCode, ms: Date.now() - started }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ up: false, ms: Date.now() - started }); });
      req.on('error', () => resolve({ up: false, ms: Date.now() - started }));
    });

    console.log(`\n${C.cyan}Fleet services${C.reset}`);
    const results = await Promise.all(SERVICES.map(async (s) => {
      const r = s.tcp ? await probeTcp(s.host, s.port) : await probeHttp(s.host, s.port, s.path);
      return { ...s, ...r };
    }));
    for (const r of results) {
      const localOnly = r.host === '127.0.0.1' && !r.up;
      const mark = r.up
        ? `${C.green}● up${C.reset}`
        : localOnly ? `${C.gray}— not on this host${C.reset}` : `${C.red}○ down${C.reset}`;
      const addr = `${r.host}:${String(r.port).padEnd(5)}`;
      const extra = r.code ? `${C.gray}HTTP ${r.code}${C.reset}` : `${C.gray}tcp${C.reset}`;
      const ms = r.up ? `${C.gray}${r.ms}ms${C.reset}` : `${C.gray}—${C.reset}`;
      console.log(`  ${mark}  ${addr} ${r.name.padEnd(24)} ${extra.padEnd(18)} ${ms}`);
    }

    // Local listeners, labelled where we know the port.
    const labels = { 3579: 'HAKSTER-AI', 4000: 'phantom', 4199: 'free-lanes', 5006: 'junkalot',
      5555: 'miniforge', 5556: 'miniforge-dev', 8081: 'cinevault', 8082: 'claude-code-proxy',
      11434: 'ollama', 5432: 'postgres', 3001: 'app 3001', 3002: 'app 3002', 8888: 'app 8888',
      9999: 'app 9999', 9050: 'tor-socks', 80: 'http', 22: 'ssh', 53: 'dns' };
    // The platform's own tool through the one shared scanner — linux `ss`,
    // Windows `netstat -ano`, macOS `netstat` (src/listening-ports.js).
    // Owner, 2026-11-26: "/menu on msi install all need to work on install".
    // `ss` is a Linux tool, so on Windows this command used to print a bare
    // "unavailable" and list nothing; the scan now reports what the machine
    // actually has, and a missing tool is named instead of disguised as an
    // empty host.
    const scan = await require('./src/listening-ports').scanPorts(4000);
    const listening = scan.ok ? scan.ports : [];
    console.log(`\n${C.cyan}Listening on this host${C.reset}`);
    if (!listening.length) {
      console.log(`  ${C.gray}(no reading — ${scan.reason || 'no port tool'} · scanned with ${scan.backend || 'unknown'})${C.reset}`);
    } else {
      for (const port of listening) {
        console.log(`  ${C.green}●${C.reset} ${String(port).padEnd(6)} ${labels[port] ? labels[port] : `${C.gray}unmapped${C.reset}`}`);
      }
    }

    // ── Your projects' ports ──────────────────────────────────────────────
    // The list above is THIS machine's. A user's own projects get their own
    // block, out of a band no OS hands out for outbound connections and clear
    // of the owner's map — derived from the signed-in account, then measured
    // against the listeners we just scanned (§13: a port is not "free" until a
    // scan says so). Recorded per account so a re-run keeps the same numbers.
    try {
      const login = require('./src/login');
      const userPorts = require('./src/user-ports');
      const prof = login.profile();
      const alloc = userPorts.ensureUserPorts({ profile: prof || {}, busy: listening });
      if (alloc && !alloc.error) {
        const who = prof && (prof.email || prof.username)
          ? `${prof.username ? `${prof.username} · ` : ''}${prof.email || ''}`.replace(/ · $/, '')
          : 'this machine (not signed in yet)';
        console.log(`${C.cyan}Your project ports${C.reset} ${C.gray}· ${who}${C.reset}`);
        console.log(`  ${C.gray}band ${alloc.band[0]}–${alloc.band[1]} · never the owner's map, never an OS outbound port${C.reset}`);
        for (const p of alloc.ports) {
          const mark = p.port && !listening.includes(p.port) ? `${C.green}●${C.reset}` : `${C.red}○${C.reset}`;
          const note = p.port && !listening.includes(p.port) ? '' : `${C.gray} in use — re-run to move it${C.reset}`;
          console.log(`  ${mark} ${String(p.port || '—').padEnd(6)} ${p.name}${note}`);
        }
        console.log(`  ${C.gray}${alloc.saved ? 'saved' : 'kept'} · ${userPorts.storePath()}${alloc.reused ? ` · ${alloc.reused} kept as before` : ''}${C.reset}`);
        if (alloc.moved && alloc.moved.length) {
          console.log(`  ${C.gray}moved ${alloc.moved.map((m) => `${m.name} ${m.from}→${m.to || '?'}`).join(' · ')}${C.reset}`);
        }
        if (!prof) {
          console.log(`  ${C.gray}run 'hakster login' so these stay keyed to your account${C.reset}`);
        }
      } else if (alloc && alloc.error) {
        console.log(`${C.yellow}your project ports: ${alloc.error}${C.reset}`);
      }
    } catch (err) {
      console.log(`${C.gray}your project ports: unavailable (${err.message})${C.reset}`);
    }
    console.log();
  });

// ── agent (one-shot with SSE) ───────────────────────────────────────────
program
  .command('agent <prompt>')
  .description('Run a one-shot agent task with full tool loop (non-interactive)')
  .option('-s, --system <prompt>', 'System prompt override')
  .option('-m, --model <model>', 'Model to use (e.g. glm-5.1:cloud-ctx)')
  .option('-p, --provider <name>', 'Provider (ollama, openai, anthropic, etc)')
  .option('--no-full-auto', 'Disable full autonomous mode (require confirmations)')
  .option('--low-token', 'Enable low-token mode (aggressive context limits to save credits)')
  .action(async (prompt, opts) => {
    let serverCfg = {};
    try { serverCfg = getConfig(); } catch { /* no server */ }
    const { server, apiKey } = serverCfg;

    // ── No server or offline — use offline mode ──
    if (!server) {
      console.log(`${C.yellow}  ⚠ No server configured — using OFFLINE MODE${C.reset}\n`);
      try {
        const trustCfg = mem.loadTrust();
        const sysPrompt = ui.buildSystemPrompt(false, 8192, trustCfg);
        const history = [{ role: 'user', content: prompt }];
        const fullResponse = await offlineAgentLoop(history, sysPrompt, { maxRounds: 30, model: opts.model });
        console.log('\n');
        try { ui.renderMarkdown(fullResponse); } catch { console.log(fullResponse); }
        console.log(`\n${C.green}── done (offline) ──${C.reset}`);
      } catch (err) {
        console.error(`${C.red}  ✗ Offline error: ${err.message}${C.reset}`);
        process.exit(1);
      }
      return;
    }

    const sysPrompt = opts.system || '';
    const agentCwd = inferAgentCwd(prompt);
    const body = JSON.stringify({
      messages: [
        { role: 'system', content: sysPrompt },
        { role: 'user', content: prompt },
      ],
      stream: true,
      provider: opts.provider || DEFAULT_AI_PROVIDER,
      model: opts.model || DEFAULT_MODEL,
      ...(agentCwd ? { cwd: agentCwd } : {}),
      clientMachine: hostSnapshot(),
      ...(opts.fullAuto ? { approvalMode: 'full-auto' } : {}),
      ...(opts.lowToken ? { lowToken: true } : {}),
    });
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    try {
      const res = await fetchUrl(`${server}/api/agent/run`, { method: 'POST', headers, body, timeoutMs: 15000 });
      res.socket.on('error', () => {
        console.error(`\n${C.red}✗ Connection lost${C.reset}`);
      });
      let buffer = '';
      let fullText = '';
      let toolCount = 0;
      let spinner = null;
      const stopSpinner = () => { if (spinner) { spinner.stop(); spinner = null; } };

      // ── SSE idle watchdog for one-shot agent ──
      const agentWatchdog = makeSseIdleWatchdog(res, () => {
        console.error(`\n${C.red}✗ SSE stream stalled (no data for ${SSE_IDLE_TIMEOUT_MS / 1000}s) — aborting${C.reset}`);
        stopSpinner();
      });

      res.on('data', (chunk) => {
        agentWatchdog.arm(); // reset idle timer on every incoming chunk
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const evt = JSON.parse(line.slice(6));
            if (evt.type === 'delta') {
              stopSpinner();
              process.stdout.write(evt.content);
              fullText += evt.content;
            } else if (evt.type === 'tool_use' || evt.type === 'tool_call') {
              stopSpinner();
              toolCount++;
              const tname = evt.tool || evt.tool_name || evt.name || 'unknown';
              process.stdout.write(`\n${C.gray}[tool ${toolCount}: ${tname}]${C.reset}\n`);
            } else if (evt.type === 'tool_result' || evt.type === 'tool_call_result') {
              const r = (evt.result || evt.tool_result || '').toString().slice(0, 300);
              process.stdout.write(`${C.gray}[result: ${r}]${C.reset}\n`);
            } else if (evt.type === 'tool_call_start') {
              stopSpinner();
              toolCount++;
              process.stdout.write(`\n${C.gray}[tool ${toolCount}: ${evt.tool_name}]${C.reset}\n`);
            } else if (evt.type === 'error') {
              stopSpinner();
              process.stdout.write(`\n${C.red}Error: ${evt.error}${C.reset}\n`);
            } else if (evt.type === 'loop_detected') {
              stopSpinner();
              process.stdout.write(`\n${C.yellow}⚠ ${evt.message}${C.reset}\n`);
            } else if (evt.type === 'auto_nudge') {
              process.stdout.write(`\n${C.cyan}⚡ ${evt.message || 'Nudging model to use tools...'}${C.reset}\n`);
            } else if (evt.type === 'phase') {
              const phaseColors = { THINK: C.blue, PLAN: C.yellow, ACT: C.green, OBSERVE: C.cyan, REFLECT: C.magenta, CONSOLIDATE: C.red };
              const phaseIcons  = { THINK: '🧠', PLAN: '📋', ACT: '⚡', OBSERVE: '👁', REFLECT: '🪞', CONSOLIDATE: '📦' };
              const pc = phaseColors[evt.phase] || C.gray;
              const pi = phaseIcons[evt.phase] || '•';
              const turn = evt.turn !== undefined ? ` [turn ${evt.turn}]` : '';
              stopSpinner();
              process.stdout.write(`\n${pc}  ${pi} ${evt.phase}${turn}${C.reset}\n`);
              spinner = ui.thinkingAnimation(opts.model || '', evt.phase);
            } else if (evt.type === 'max_turns') {
              stopSpinner();
              process.stdout.write(`\n${C.yellow}⚠ Max turns (${evt.maxTurns}) reached${C.reset}\n`);
            } else if (evt.type === 'done') {
              stopSpinner();
              if (evt.model || evt.provider) {
                const costStr = evt.cost ? ` · $${Number(evt.cost).toFixed(4)}` : '';
                process.stdout.write(`\n${C.gray}[answered by ${evt.provider || DEFAULT_AI_PROVIDER}/${evt.model}${costStr}]${C.reset}\n`);
              }
              process.stdout.write('\n');
            }
          } catch {}
        }
      });

      res.on('end', () => {
        agentWatchdog.stop();
        console.log(`\n${C.green}── done (${toolCount} tool calls) ──${C.reset}`);
      });

      res.on('error', (err) => {
        agentWatchdog.stop();
        console.error(`${C.red}Stream error: ${err.message}${C.reset}`);
        process.exit(1);
      });
    } catch (err) {
      // ── Fall back to offline mode for one-shot agent ──
      console.log(`${C.yellow}  ⚠ Server unreachable — trying OFFLINE MODE...${C.reset}\n`);
      try {
        const trustCfg = mem.loadTrust();
        const sysPrompt2 = ui.buildSystemPrompt(false, 8192, trustCfg);
        const history2 = [{ role: 'user', content: prompt }];
        const fullResponse = await offlineAgentLoop(history2, sysPrompt2, { maxRounds: 30, model: opts.model });
        console.log('\n');
        try { ui.renderMarkdown(fullResponse); } catch { console.log(fullResponse); }
        console.log(`\n${C.green}── done (offline) ──${C.reset}`);
      } catch (offlineErr) {
        console.error(`${C.red}  ✗ Offline error: ${offlineErr.message}${C.reset}`);
        process.exit(1);
      }
    }
  });

// ════════════════════════════════════════════════════════════════════════
// ── NEW STANDALONE COMMANDS ──────────────────────────────────────────────
// ════════════════════════════════════════════════════════════════════════

// ── providers ───────────────────────────────────────────────────────────
program
  .command('providers')
  .description('List all available AI providers (online and offline)')
  .action(async () => {
    const inv = providers.collectProviderInventory();
    console.log(`\n${C.cyan}AI Provider Inventory:${C.reset}\n`);
    let available = 0;
    for (const p of inv) {
      const sc = p.status === '✓' ? C.green : p.status === '⚠' ? C.yellow : C.red;
      if (p.status === '✓') available++;
      const modelStr = p.model ? ` ${C.gray}model: ${p.model}${C.reset}` : '';
      console.log(`  ${sc}${p.status}${C.reset} ${p.name.padEnd(14)} ${C.gray}${(p.reason || '').padEnd(32)}${C.reset} ${C.dim}${p.cost}${C.reset}${modelStr}`);
    }
    console.log(`\n  ${C.cyan}${available} available / ${inv.length} total${C.reset}`);
    // Check ollama status
    const ollamaOnline = await providers.isOllamaOnline();
    console.log(`  ${ollamaOnline ? C.green + '✓' : C.gray + '○'}${C.reset} Ollama: ${ollamaOnline ? 'online' : 'offline'}\n`);
  });

// ── team ────────────────────────────────────────────────────────────────
program
  .command('team [workflow] [prompt...]')
  .description('Run an agent team workflow (e.g. hakster team fix "bug description")')
  .action(async (workflow, promptParts) => {
    const prompt = (promptParts || []).join(' ');

    if (!workflow || !ui.TEAM_WORKFLOWS[workflow]) {
      console.log(`\n${C.cyan}Agent Team Roster:${C.reset}\n`);
      for (const [id, agent] of Object.entries(ui.AGENT_TEAM)) {
        console.log(`  ${agent.emoji} ${C.green}${agent.name}${C.reset} ${C.gray}[${id}] ${agent.callerId} · ${agent.model}${C.reset}`);
      }
      console.log(`\n${C.cyan}Team Workflows:${C.reset}\n`);
      for (const [id, wf] of Object.entries(ui.TEAM_WORKFLOWS)) {
        console.log(`  ${C.green}${id}${C.reset} ${C.gray}— ${wf.name}: ${wf.desc}${C.reset}`);
      }
      console.log(`\n${C.gray}Usage: hakster team <workflow> "your task"${C.reset}`);
      console.log(`${C.gray}Example: hakster team fix "login button doesn't work"${C.reset}\n`);
      return;
    }

    if (!prompt) {
      console.log(`${C.yellow}Please provide a task prompt.${C.reset}`);
      console.log(`${C.gray}Example: hakster team fix "login button doesn't work"${C.reset}`);
      return;
    }

    const wf = ui.TEAM_WORKFLOWS[workflow];
    console.log(`\n${C.cyan}🚀 Running Team Workflow: ${wf.name}${C.reset}`);
    console.log(`  ${C.gray}Pipeline: ${wf.desc}${C.reset}\n`);

    // Run each agent in sequence
    let accumulatedContext = `Task: ${prompt}\n`;
    for (let i = 0; i < wf.agents.length; i++) {
      const agentId = wf.agents[i];
      const agent = ui.AGENT_TEAM[agentId];
      if (!agent) continue;

      console.log(`\n${C.cyan}━━━ [${i + 1}/${wf.agents.length}] ${agent.emoji} ${agent.name} ${C.gray}(${agent.callerId})${C.reset} ━━━\n`);

      const agentPrompt = `${agent.prompt}\n\nContext from previous agents:\n${accumulatedContext}\n\nExecute your specialty now.`;
      const messages = [
        { role: 'system', content: agent.prompt },
        { role: 'user', content: accumulatedContext },
      ];

      try {
        // Try server first, then offline
        let response;
        let serverCfg = {};
        try { serverCfg = getConfig(); } catch {}

        if (serverCfg.server && !_offlineMode) {
          try {
            const sseBody = JSON.stringify({
              messages: [{ role: 'system', content: agent.prompt }, { role: 'user', content: accumulatedContext }],
              stream: true,
              provider: DEFAULT_AI_PROVIDER,
              model: agent.model,
              ...(inferAgentCwd(accumulatedContext) ? { cwd: inferAgentCwd(accumulatedContext) } : {}),
              clientMachine: hostSnapshot(),
            });
            const sseHeaders = { 'Content-Type': 'application/json' };
            if (serverCfg.apiKey) sseHeaders['Authorization'] = `Bearer ${serverCfg.apiKey}`;
            const res = await fetchUrl(`${serverCfg.server}/api/agent/run`, { method: 'POST', headers: sseHeaders, body: sseBody, timeoutMs: 15000 });
            let sseBuf = '';
            response = '';
            await new Promise((resolve) => {
              res.on('data', (chunk) => {
                sseBuf += chunk.toString();
                const lines = sseBuf.split('\n');
                sseBuf = lines.pop();
                for (const line of lines) {
                  if (!line.startsWith('data: ')) continue;
                  try {
                    const evt = JSON.parse(line.slice(6));
                    if (evt.type === 'delta') { process.stdout.write(evt.content); response += evt.content; }
                    else if (evt.type === 'done') { resolve(); }
                  } catch {}
                }
              });
              res.on('end', resolve);
              res.on('error', resolve);
            });
            if (!response) throw new Error('No response from server');
          } catch (serverErr) {
            // Fall back to offline
            response = await offlineLLMCall(messages, { model: agent.model, maxTokens: 4096 });
            process.stdout.write(response);
          }
        } else {
          response = await offlineLLMCall(messages, { model: agent.model, maxTokens: 4096 });
          process.stdout.write(response);
        }

        accumulatedContext += `\n\n[${agent.name} output]:\n${response}\n`;
        console.log(`\n${C.green}  ✅ ${agent.name} done${C.reset}`);
      } catch (err) {
        console.log(`\n${C.red}  ✗ ${agent.name} failed: ${err.message}${C.reset}`);
      }
    }

    console.log(`\n${C.green}═══ Team workflow complete ═══${C.reset}\n`);
  });

// ── usb ─────────────────────────────────────────────────────────────────
program
  .command('usb')
  .description('Show USB status and sync options')
  .action(async () => {
    const status = mem.usbStatus();
    if (status.mounted) {
      console.log(`${C.green}✓ USB drive mounted${C.reset}`);
      console.log(`  ${C.gray}Path: ${status.path}${C.reset}`);
      console.log(`  ${C.gray}All mounts: ${status.paths.join(', ')}${C.reset}`);
      if (status.files.length) {
        console.log(`  ${C.gray}Sample files: ${status.files.join(', ')}${C.reset}`);
      }
      console.log(`\n${C.cyan}Sync options:${C.reset}`);
      console.log(`  ${C.gray}hakster usb sync${C.reset} — sync config files to USB`);
    } else {
      console.log(`${C.yellow}No USB drives mounted.${C.reset}`);
      console.log(`${C.gray}USB paths checked: ${mem.USB_PATHS.join(', ')}${C.reset}`);
      console.log(`\n${C.gray}Mount a USB drive to /media/ghost/ to enable sync.${C.reset}`);
    }

    // Also show sync status
    const trustCfg = mem.loadTrust();
    if (trustCfg.auto_usb_sync) {
      console.log(`\n${C.green}✓ Auto USB sync enabled${C.reset}`);
    } else {
      console.log(`\n${C.gray}Auto USB sync disabled${C.reset}`);
    }
  });

// ── TUI mode — Ink/React interface ───────────────────────────────────────
program
  .command('ui')
  .description('Launch the haksterAI TUI (the dashboard — same screen as `hakster tui`)')
  .action(() => {
    // Owner, 2026-11-26: "rplace old with new tui".
    //
    // `hakster ui` used to open the older Ink/React renderer (ui.mjs). Ink stays
    // in the tree only as the fallback the dashboard takes on a machine that
    // cannot load the native renderer — it is never a screen of its own, because
    // two TUIs means two things to keep in sync on every change (§39.4, §49.1).
    // Both names reach the one dashboard this CLI ships.
    //
    // Re-entry is a fresh process with inherited stdio, so the dashboard's real
    // launch path (Bun detection, renderer floor, the renderer owning the
    // terminal) runs exactly as it does for bare `hakster` and `hakster tui`,
    // with nothing duplicated here to drift.
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, [__filename, 'tui'], { stdio: 'inherit' });
    if (res.error) {
      console.error(`${C.red}✗ Could not start the dashboard TUI.${C.reset}`);
      console.error(`${C.dim}${res.error.message}${C.reset}`);
      process.exit(1);
    }
    process.exit(typeof res.status === 'number' ? res.status : 1);
  });

// ── tui mode — the OpenTUI dashboard TUI (ui-fb.mjs) ─────────────────────
// The TUI uses @opentui/core, which loads a native Zig binary via Bun's FFI.
// When the CLI is running under Node, we re-exec the TUI under Bun so the
// native engine can load. When already under Bun, the bundle is imported
// directly. The CliRenderer owns all terminal setup (raw mode, alternate
// screen, cursor, restore), so the manual terminal handling from the old
// Ink-based `ui` command is not replicated here.
program
  .command('tui')
  .description('Launch the dashboard TUI: live grid panels, ad rail, model picker')
  .action(() => {
    if (!process.stdin.isTTY) {
      console.log(`${C.red}✗ TUI requires a real terminal (TTY).${C.reset}`);
      console.log(`${C.dim}Run it directly in your terminal, not through a pipe.${C.reset}`);
      process.exit(1);
    }

    const version = require('./package.json').version;
    // One CLI, two renderers: the OpenTUI dashboard (ui-fb.mjs, needs Bun) is
    // the default; the Ink chat TUI (ui.mjs) is the fallback so `hakster` opens
    // a TUI on every machine instead of printing an install error.
    // Where the dashboard lane's decisions are recorded. Ink takes the alternate
    // screen a moment after this prints and wipes the line, so the reason is
    // also written here and `hakster doctor` reads it back — a paid box reported
    // "input bar only" with no way to see why it had been downgraded (Surface
    // Pro, 2026-11-26).
    const dashboardLogFile = () => path.join(haksterDir(), 'logs', 'dashboard-tui.log');
    const noteDashboard = (line) => {
      try {
        const file = dashboardLogFile();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, `${new Date().toISOString()}  ${line}\n`);
      } catch { /* a log we cannot write must never block a start */ }
    };
    const fallbackInk = (why) => {
      if (why) {
        console.error(`${C.yellow}${why}${C.reset}`);
        console.error(`${C.dim}  opening the Ink TUI instead — "hakster doctor" shows the full picture.${C.reset}`);
        noteDashboard(`ink-fallback  ${why}`);
      }
      // React's development build prints key-prop warnings straight into the
      // alternate screen; the TUI is not running React DevTools, so use the
      // production build and keep the screen clean.
      process.env.NODE_ENV = process.env.NODE_ENV || 'production';
      const openInk = () => import('./ui.mjs').then(mod => {
        try { mod.start(); }
        catch (err) { console.error(err); process.exit(1); }
      }).catch(err => {
        console.error(`${C.red}✗ No TUI available.${C.reset}`);
        console.error(err && err.message ? err.message : err);
        process.exit(1);
      });
      // A fallback install is the one that most needs the newest build, because
      // the fix for whatever sent it here ships in that build — and cli/ui.mjs is
      // a frozen bundle with no updater of its own. Without this, a machine that
      // lands on the fallback never checks, never stages and never applies, so it
      // is stuck on the old code for good (found 2026-11-26 on the Surface Pro:
      // "it shows input bar tui only", while the fix that opens the dashboard was
      // already published). Bounded and best-effort: an offline machine opens the
      // TUI unchanged, and the apply refuses a source checkout exactly like every
      // other path (§43.4). The restart is the operator's keystroke, never ours
      // (§45.1) — this path only installs and says so.
      (async () => {
        // The Ink bundle's own splash is three lines of box drawing with a
        // frozen `v0.1.0` ("didnt show png logo matrix etc" — Surface Pro,
        // 2026-11-26) and it lives in a bundle with no source. So the real
        // hacker start screen is drawn here, before Ink takes the terminal,
        // and the bundle's copy is switched off. Both are best-effort: a
        // failure here opens the TUI as it always did.
        process.env.HAKSTER_NO_SPLASH = '1';
        try { await require('./src/cli-splash').playSplash(); } catch { /* never block a start */ }
        let updater = null;
        try { updater = require('./src/updater'); } catch { /* older tree */ }
        if (!updater || typeof updater.checkForUpdate !== 'function') return;
        process.stdout.write(`${C.dim}· checking for a newer build…${C.reset}\r`);
        const res = await updater.checkForUpdate({ timeoutMs: 5000 });
        process.stdout.write(`${' '.repeat(34)}\r`);
        if (!res || res.status !== 'staged') return;
        const applied = typeof updater.applyPending === 'function' ? updater.applyPending() : null;
        if (applied && applied.applied) {
          console.log(`${C.green}✔ Update installed · v${applied.version}${C.reset} ${C.dim}— restart the CLI to see it${C.reset}`);
        } else if (applied && applied.reason && applied.reason !== 'current') {
          console.log(`${C.dim}⬆ v${res.version} is staged — re-run the installer to apply it here.${C.reset}`);
        }
      })().catch(() => { /* offline or no updater: open as it is */ }).finally(openInk);
    };

    if (process.versions.bun) {
      // Already under Bun — import the bundle directly. The staged-update
      // choice has to happen BEFORE that import, exactly as tui-entry does it
      // for a Node start, or this path would silently apply or skip an update
      // without ever asking (owner, 2026-11-23).
      (async () => {
        try {
          const updater = require('./src/updater');
          const choice = typeof updater.promptStagedUpdate === 'function' ? await updater.promptStagedUpdate() : null;
          if (!choice || choice.action !== 'wait') {
            const applied = updater.applyPending();
            if (applied && applied.applied) {
              console.log(`${C.green}✓ CLI updated to v${applied.version}${C.reset} ${C.gray}(was v${applied.from})${C.reset}`);
            }
          } else {
            console.log(`${C.dim}⬆ v${choice.pending.version} staged — will ask again on the next start.${C.reset}`);
          }
        } catch {
          /* updater unavailable — open the TUI as it is */
        }
        import('./ui-fb.mjs').then(mod => {
          try { mod.start({ version }); }
          catch (err) { console.error(err); process.exit(1); }
        }).catch(() => fallbackInk('ui-fb.mjs is not built'));
      })();
      return;
    }

    // Running under Node — re-exec the TUI under Bun.
    const { spawn } = require('child_process');
    const path = require('path');
    const entry = path.join(__dirname, 'tui-entry.mjs');
    // The renderer the CLI ships is @opentui/core 0.9.x, whose own package.json
    // declares `bun >= 1.3.14`. An older Bun loads the bundle, then fails inside
    // the native library — which on Windows reads as "the dashboard opened and
    // vanished" with nothing to act on. A Bun from bun.sh can be years old, so
    // the version is measured before the screen is taken (§10, §13, §50.1).
    // The floor is per machine, not one number for every box. The renderer is a
    // native library loaded through bun:ffi, and Bun 1.3 has no FFI on Windows
    // arm64 — so an arm64 Surface Pro needs 1.4.0+ (OpenTUI's documented Windows
    // requirement). A 1.3.x there passed the flat 1.3.14 check, imported the
    // bundle and died at the first native call: the "input bar, no grids, nothing
    // responds" screen the owner reported (2026-11-26). minBunFor() answers for
    // this platform and CPU; the literal stays as the fallback for an older tree.
    let MIN_BUN = [1, 3, 14];
    try {
      const rpFloor = require('./src/runtime-paths');
      if (typeof rpFloor.minBunFor === 'function') MIN_BUN = rpFloor.minBunFor();
    } catch { /* older tree: the renderer's own flat floor */ }
    const olderThan = (v, min) => {
      for (let i = 0; i < min.length; i += 1) {
        if (v[i] !== min[i]) return v[i] < min[i];
      }
      return false;
    };
    // A Bun being present is not enough — it has to be new enough for the
    // renderer. The machine's own Bun is tried first, but an OLD one must not
    // shadow a supported one our installer brought: on a Windows box with an
    // early Bun still on PATH the installer said "Bun is already here", this
    // refused that Bun, and the paid dashboard was silently replaced by the
    // input-only Ink screen while every step reported success (Surface Pro,
    // 2026-11-26). So every candidate is measured and unusable ones are skipped.
    let bun = null;
    let bunPick = null;
    try {
      bunPick = require('./src/runtime-paths').findSupportedBun(MIN_BUN);
      bun = bunPick && bunPick.path;
    } catch { /* older tree */ }
    if (!bun) {
      const stale = (bunPick && bunPick.skipped) || [];
      fallbackInk(stale.length
        ? `Bun ${stale[0].version.join('.')} (${stale[0].path}) is older than the dashboard's ${MIN_BUN.join('.')} — `
          + 're-run the installer (or: irm bun.sh/install.ps1 | iex), then start the CLI again'
        : 'Bun is not installed (re-run the installer, or install Bun from bun.sh to get the full dashboard)');
      return;
    }
    // The TUI cannot start without OpenTUI's per-platform native package
    // (@opentui/core-<os>-<arch>). A dependency install that skipped optional
    // packages, or a copy moved between machines, leaves the bundle importable
    // but the native library absent - and the dashboard then dies the instant it
    // opens. Resolving it is a file lookup: the answer is known BEFORE the TUI
    // takes the screen, so this reports the real reason instead of a crash
    // (Surface Pro, 2026-11-26 - "dashboard tui failed", cause unknown).
    // A package is on disk when its directory holds a package.json. It is checked
    // this way and NOT with require.resolve: these packages publish an exports map
    // with only "bun" and "import" conditions, so require.resolve throws
    // ERR_PACKAGE_PATH_NOT_EXPORTED on a package that is installed and fine.
    const installed = (name) => {
      const fsmod = require('fs');
      // Ask the loader's own question first: the core imports its platform
      // package from ITS directory, so a renderer that exists only in another
      // node_modules tree is invisible to it however present it looks here.
      try {
        if (require('./src/runtime-paths').packageDir(name)) return true;
      } catch { /* older tree: fall through to the plain search */ }
      for (const dir of (require.resolve.paths(name) || [])) {
        if (fsmod.existsSync(path.join(dir, name, 'package.json'))) return true;
      }
      return false;
    };
    // The version of an installed package, or ''. A renderer package must be the
    // SAME version as the @opentui/core it serves: an update that moved core but
    // could not reinstall the optional platform package leaves the dashboard
    // loading a mismatched native library, which dies at its first frame with
    // nothing useful on screen (the same class of failure as a missing package,
    // and reported the same way — Surface Pro, 2026-11-26).
    const installedVersion = (name) => {
      const fsmod = require('fs');
      // Same reason as `installed`: a core-relative hit is the one the native
      // loader will actually find, so its version is the version that matters.
      try {
        const dir = require('./src/runtime-paths').packageDir(name);
        if (dir) {
          try { return String(JSON.parse(fsmod.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || ''); } catch { return ''; }
        }
      } catch { /* older tree: fall through to the plain search */ }
      for (const dir of (require.resolve.paths(name) || [])) {
        const file = path.join(dir, name, 'package.json');
        if (fsmod.existsSync(file)) {
          try { return String(JSON.parse(fsmod.readFileSync(file, 'utf8')).version || ''); } catch { return ''; }
        }
      }
      return '';
    };
    // The packages that can satisfy the dashboard's renderer on this OS/CPU.
    // Linux lists musl first, exactly as before; the others have one name.
    const platformPackages = () => (process.platform === 'linux'
      ? [`@opentui/core-linux-${process.arch}-musl`, `@opentui/core-linux-${process.arch}`]
      : [`@opentui/core-${process.platform}-${process.arch}`]);
    // The version the platform package must match — read from the @opentui/core
    // copy this install actually holds, so a repair command names a published
    // version instead of a guess. Absent means the spec is left unpinned.
    const coreVersion = () => {
      const fsmod = require('fs');
      try {
        for (const dir of (require.resolve.paths('@opentui/core') || [])) {
          const file = path.join(dir, '@opentui', 'core', 'package.json');
          if (fsmod.existsSync(file)) {
            return String(JSON.parse(fsmod.readFileSync(file, 'utf8')).version || '');
          }
        }
      } catch { /* version unknown — the repair command stays unpinned */ }
      return '';
    };
    // One command an operator can act on. Both installers now install this
    // package themselves, so reaching a message here means it was skipped or
    // the copy was moved between machines (Surface Pro, 2026-11-26: the screen
    // showed a failure and no way forward).
    const nativeFix = (name) => {
      const pkg = name || platformPackages()[0];
      const ver = coreVersion();
      const spec = pkg + (ver ? '@' + ver : '');
      // Installed into THIS copy's own directory, so the lookup above finds it on
      // every layout. A plain `npm install -g` can land in a different prefix than
      // the one the CLI was installed with — the Windows plain-prefix install is
      // exactly that — and the package would be "installed" yet still invisible.
      return `cd "${__dirname}" && npm install --no-save --no-package-lock ${spec}`;
    };
    const nativeGap = () => {
      const want = platformPackages();
      const have = want.find((mod) => installed(mod));
      if (!have) {
        if (!installed('@opentui/core')) {
          return { what: '@opentui/core', why: 'the OpenTUI runtime is not installed with this copy', fix: nativeFix(want[0]) };
        }
        return { what: want[0], why: 'npm skipped its optional platform package for this OS/CPU', fix: nativeFix(want[0]) };
      }
      // Present is not the same as matching: the native package must carry the
      // same version as the core that loads it.
      const coreV = installedVersion('@opentui/core');
      const platV = installedVersion(have);
      if (coreV && platV && coreV !== platV) {
        return { what: have, why: `it is ${platV} but @opentui/core is ${coreV} — this copy was updated without its renderer`, fix: nativeFix(have) };
      }
      return null;
    };
    const gap = nativeGap();
    if (gap) {
      fallbackInk(`${gap.what} is missing — ${gap.why}. Fix it with: ${gap.fix}`);
      return;
    }

    // The version is measured again here for the one case the selection above
    // could not settle: a launcher (a .cmd shim) that would not answer
    // --version. It is enforced with the same floor and the same message.
    const bunVersionOf = () => {
      const { spawnSync } = require('child_process');
      try {
        const r = spawnSync(bun, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
        const m = String((r && r.stdout) || '').trim().match(/(\d+)\.(\d+)\.(\d+)/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
      } catch { return null; }
    };
    const bunVer = bunVersionOf();
    if (bunVer && olderThan(bunVer, MIN_BUN)) {
      fallbackInk(
        `Bun ${bunVer.join('.')} is older than the dashboard's ${MIN_BUN.join('.')} — `
        + 'install Bun from bun.sh (or re-run the installer), then start the CLI again'
      );
      return;
    }

    // A .cmd/.bat launcher (Windows npm shim) cannot be spawned directly; it
    // needs the shell, and the quoted form keeps a path with spaces intact.
    const viaShell = /\.(cmd|bat)$/i.test(bun);
    // stderr is piped, not inherited, for one reason: the dashboard draws in the
    // terminal's ALTERNATE screen, so a crash prints its error inside a screen
    // that is wiped when the process exits. That is why a failed start showed our
    // one line and never the cause (Surface Pro, 2026-11-26). Captured here, the
    // real message survives; stdout and stdin still go straight to the terminal so
    // the TUI draws exactly as before.
    // Hand the renderer the library file we resolved. Core would otherwise
    // import its platform package from its OWN directory — and a global npm
    // install can hold that package somewhere core's import cannot see, which
    // fails with "Cannot find package" the instant the screen opens. Pointing
    // OPENTUI_LIB_PATH at a file we verified makes the install layout irrelevant.
    // Never overrides an operator who set it themselves (§2, §49).
    const spawnEnv = { ...process.env, HAKSTER_TUI_VERSION: version };
    let nativeLib = null;
    try {
      const rp = require('./src/runtime-paths');
      if (typeof rp.nativeLibrary === 'function') nativeLib = rp.nativeLibrary();
    } catch { /* older tree: let core resolve it as before */ }
    if (nativeLib && !spawnEnv.OPENTUI_LIB_PATH) spawnEnv.OPENTUI_LIB_PATH = nativeLib.file;

    // Loading the bundle proves the JavaScript; it does NOT prove the renderer.
    // A Bun without FFI (1.3 on Windows arm64) or a native library missing its
    // own dependencies imports the bundle fine and then dies at the first native
    // call — after the screen is taken, which is what "input bar, no grids,
    // nothing responds" looked like (owner, 2026-11-26). The load is therefore
    // measured BEFORE the dashboard opens, and a failure is named here instead
    // of becoming a mute Ink screen. Read-only: dlopen, nothing runs (§11).
    if (nativeLib) {
      let nativeProbe = { ok: null, reason: 'not measured' };
      try {
        const rpNative = require('./src/runtime-paths');
        if (typeof rpNative.probeNative === 'function') {
          nativeProbe = rpNative.probeNative(bun, nativeLib.file, { timeoutMs: 15000 });
        }
      } catch { /* older tree: no probe, start as before */ }
      if (nativeProbe.ok === false) {
        try { process.stdout.write('\x1b[?1049l\x1b[?25h\r\n'); } catch { /* no tty */ }
        console.error(`${C.red}✗ the dashboard's renderer will not load under this Bun.${C.reset}`);
        console.error(`${C.dim}  on: ${process.platform} ${process.arch} · Bun ${(bunVer || []).join('.') || 'unknown'} (${bun})${C.reset}`);
        console.error(`${C.dim}  library: ${nativeLib.file}${C.reset}`);
        console.error(`${C.yellow}  cause: ${nativeProbe.reason}${C.reset}`);
        if (process.platform === 'win32' && process.arch === 'arm64') {
          console.error(`${C.dim}  Windows on ARM needs Bun 1.4.0 or newer for the native renderer.${C.reset}`);
          console.error(`${C.dim}  fix:  irm bun.sh/install.ps1 | iex   then start the CLI again (§38.5 latency: this check is one dlopen)${C.reset}`);
        } else {
          console.error(`${C.dim}  next: run "hakster doctor" — one block names what is missing.${C.reset}`);
        }
        fallbackInk(null);
        return;
      }
    }
    const spawnOpts = {
      stdio: ['inherit', 'inherit', 'pipe'],
      env: spawnEnv,
    };
    const child = viaShell
      ? spawn(`"${bun}" "${entry}"`, { ...spawnOpts, shell: true })
      : spawn(bun, [entry], spawnOpts);

    // ── CLI killer, launcher half (owner, 2026-11-30) ─────────────────────
    // The dashboard must never outlive this process. The normal path is
    // untouched: the operator quits the TUI, the child closes, and the handler
    // below exits us. These handlers cover the other exits — a closed terminal
    // (SIGHUP), a SIGTERM from a script or the desktop, or this process ending
    // without the child having closed — where the bun child used to be left
    // running on the box. It only ever signals the child this call spawned.
    const childGone = () => child.exitCode !== null || child.signalCode !== null;
    const stopTuiChild = () => {
      try { if (!childGone()) child.kill('SIGTERM'); } catch { /* already gone */ }
    };
    // A signal exit: stop the child, force it after a moment, and never let a
    // wedged child hold this process open. The ordinary quit path (child closes
    // first) is untouched and still exits through the child's close handler below.
    const onSignalExit = () => {
      stopTuiChild();
      setTimeout(() => { try { if (!childGone()) child.kill('SIGKILL'); } catch { /* gone */ } }, 900);
      setTimeout(() => process.exit(0), 2500);
    };
    process.on('exit', stopTuiChild);
    process.on('SIGHUP', onSignalExit);
    process.on('SIGTERM', onSignalExit);

    let errBuf = '';
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        // Written through as well as captured, so the TUI's own notices (an
        // applied update, a warning) read exactly as they did when stderr was
        // inherited and nothing that used to be visible goes quiet. The bundle
        // renders entirely on stdout, so this cannot disturb the drawing.
        try { process.stderr.write(chunk); } catch { /* closed terminal */ }
        errBuf += chunk.toString();
        // A crash trace is short; a chatty one still cannot eat the heap.
        if (errBuf.length > 64000) errBuf = errBuf.slice(-32000);
      });
    }

    // The point at the real cause of a dashboard crash, from what it printed.
    const dashboardHint = (text) => {
      if (/core-(win32|linux|darwin)/i.test(text) && /cannot find|not found|module/i.test(text)) {
        return `the OpenTUI native package for this OS is missing — fix it with: ${nativeFix()}`;
      }
      if (/libopentui|\.dll|\.so\b|dlopen|bun:ffi|ffi/i.test(text)) {
        return 'the OpenTUI native library would not load — an old Bun under this build is the usual cause; run "hakster update", or install Bun from bun.sh';
      }
      if (/EPERM|EACCES|EBUSY|locked/i.test(text)) {
        return 'a file the dashboard needs is locked — close the other hakster windows and start it again';
      }
      if (/raw mode|setRawMode|ENOTTY|not a tty/i.test(text)) {
        return 'this terminal refuses raw mode — run it in Windows Terminal rather than the legacy console host';
      }
      return null;
    };

    // The dashboard is the interface this account pays for. A crash must not look
    // like a normal quit, must not leave the terminal on the alternate screen, and
    // must say what actually happened (owner, 2026-11-26, Surface Pro).
    let settled = false;
    const dashboardDied = (why) => {
      if (settled) return;
      settled = true;
      // Leave the alternate screen BEFORE printing, or the terminal restores over
      // everything written here and the report vanishes with the crash.
      try { process.stdout.write('\x1b[?1049l\x1b[?25h\r\n'); } catch { /* no tty: print as usual */ }
      const tail = errBuf.trim().split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean).slice(-12);
      // "it exited" is not a diagnosis. The chosen Bun is asked to load the same
      // bundle the TUI loads — the import only, no renderer, no screen — so the
      // report names the real cause: a bundle that will not parse, a native
      // package the core cannot find, a terminal that refuses raw mode. Without
      // this, a Windows crash and a Windows crash on another machine read
      // identically, and the operator has to guess (§10, §13, §50.1).
      let probe = { ok: null, reason: 'not measured' };
      try {
        const rp = require('./src/runtime-paths');
        if (typeof rp.probeBundle === 'function') probe = rp.probeBundle(bun, __dirname, { timeoutMs: 20000 });
      } catch { /* older tree: report what it printed and say so */ }
      const hint = dashboardHint(errBuf) || (probe.ok === false ? probe.reason : null);
      const where = `${process.platform} ${process.arch} · ${bunVer ? 'Bun ' + bunVer.join('.') : 'Bun'} (${bun})`;
      let crashLog = '';
      try {
        // The SAME file the launcher's lane note and "hakster doctor" read
        // (haksterDir(), which honours HAKSTER_HOME). It used to be written under
        // the plain home directory instead, so on a box with a custom home the
        // doctor block showed "nothing written yet" right after a crash.
        const logsDir = path.join(haksterDir(), 'logs');
        require('fs').mkdirSync(logsDir, { recursive: true });
        crashLog = path.join(logsDir, 'dashboard-tui.log');
        require('fs').writeFileSync(crashLog, [
          new Date().toISOString(),
          `exit: ${why}`,
          `host: ${where}`,
          `install: ${__dirname}`,
          `entry: ${entry}`,
          `bundle loads: ${probe.ok === true ? 'yes' : probe.ok === false ? 'no — ' + probe.reason : probe.reason}`,
          '--- stderr ---',
          errBuf || '(nothing on stderr)',
          '',
        ].join('\n'));
      } catch { /* a log we cannot write must never block the fallback */ }
      console.error(`${C.red}✗ dashboard TUI exited (${why}).${C.reset}`);
      console.error(`${C.dim}  on: ${where}${C.reset}`);
      console.error(`${C.dim}  native lib: ${nativeLib ? nativeLib.file : 'not found on disk'}${C.reset}`);
      console.error(`${C.dim}  bundle loads under that Bun: ${probe.ok === true ? 'yes — so the failure is in starting the screen' : probe.ok === false ? 'no — ' + probe.reason : probe.reason}${C.reset}`);
      if (tail.length) {
        console.error(`${C.dim}  what it said:${C.reset}`);
        for (const line of tail) console.error(`${C.dim}    ${line}${C.reset}`);
      } else {
        console.error(`${C.dim}  it printed nothing before exiting.${C.reset}`);
      }
      if (hint) console.error(`${C.yellow}  likely cause: ${hint}${C.reset}`);
      if (crashLog) console.error(`${C.dim}  full log: ${crashLog}${C.reset}`);
      // One command from here, not a hunt: the doctor block answers the five
      // questions this crash cannot (which Bun, which renderer, where, whether
      // the bundle loads, which server) on the machine that failed (§10, §13).
      console.error(`${C.dim}  next: run "hakster doctor" — one block names what is missing.${C.reset}`);
      console.error(`${C.dim}  running the simpler Ink TUI so the CLI still works.${C.reset}`);
      fallbackInk(null);
    };
    child.on('close', (code, signal) => {
      if (code === 0) { settled = true; process.exit(0); }
      // Ctrl-C / a normal stop is the operator leaving, not a failure.
      if (signal === 'SIGINT' || signal === 'SIGTERM') { settled = true; process.exit(0); }
      dashboardDied(signal ? `signal ${signal}` : `code ${code}`);
    });
    child.on('error', (err) => dashboardDied(err.message));
  });

// ── quake — the CLI in a Guake drop-down ─────────────────────────────────
// The drop-down IS the shipped look (owner, 2026-11-25: "make sure our cli
// when paid users download it it comes with quake terminal no matter what";
// "the startup like my cli does the matrix and my backsolash i have all
// included"). The package carries assets/guake-hakster.conf — his neon
// palette, DejaVu Sans Mono 11, full drop-down geometry, the transparency —
// plus assets/haksterai-backdrop.png, so a paid customer's drop-down looks
// like this one. The profile is applied once per CLI version through Guake's
// own --restore-preferences, after backing up whatever was there (§2.9), and
// Guake is only installed when the operator says yes (never silent sudo).
// Each call adds a tab named "hakster" — Guake's CLI cannot list tabs, so an
// existing one cannot be found and re-focused.
program
  .command('quake')
  .description('Open the dashboard TUI in a Guake drop-down tab, themed like ours')
  .option('--show', 'Show the drop-down window')
  .option('--hide', 'Hide the drop-down window')
  .option('--toggle', 'Toggle the drop-down window')
  .option('--setup', 'Apply the shipped Guake look and exit')
  .option('--repair', 'Re-apply the shipped Guake look even if it was applied before')
  .option('--no-setup', 'Launch without touching Guake preferences')
  .option('--yes', 'Install Guake without asking (only when it is missing)')
  .action(async (opts) => {
    const { spawnSync } = require('child_process');
    // Windows: the drop-down and the look both come from Windows Terminal
    // (src/quake-windows.js) — Guake does not exist there, and before this the
    // command had nothing to do on a paid Windows machine (Surface Pro,
    // 2026-11-26: "none of our grids tui guake for windows").
    if (process.platform === 'win32') {
      const qw = require('./src/quake-windows');
      const say = (line) => console.log(line);
      const commandline = `"${process.execPath}" "${path.join(__dirname, 'index.js')}" tui`;
      const wantsSetup = opts.setup === undefined ? true : Boolean(opts.setup);
      if (wantsSetup) {
        const wrote = qw.writeFragment({ commandline });
        if (!wrote.ok) {
          say(`${C.red}✗ could not install the Windows Terminal look (${wrote.reason})${C.reset}`);
          process.exit(1);
        }
        say(`${C.green}✓ Windows Terminal look installed${C.reset}${C.dim}${wrote.backup ? ` (previous file saved: ${wrote.backup})` : ''}${C.reset}`);
        say(`${C.dim}  ${wrote.path}${C.reset}`);
        say(`${C.dim}  it appears as the "${qw.PROFILE_NAME}" profile and colour scheme${C.reset}`);
      }
      if (opts.setup) process.exit(0);
      // Windows Terminal owns the drop-down window; there is no per-window show/
      // hide from a CLI, so those flags report the real gesture instead of
      // pretending to have done something (§10, §13).
      if (opts.hide || opts.show || opts.toggle) {
        say(`${C.yellow}◆ the drop-down is Windows Terminal's own — ${qw.quakeModeHint()}${C.reset}`);
        process.exit(0);
      }
      const wt = qw.findWindowsTerminal();
      if (!wt) {
        say(`${C.yellow}◆ Windows Terminal is not installed${C.reset}`);
        say(`${C.dim}  install it from the Microsoft Store, then run: hakster quake${C.reset}`);
        process.exit(1);
      }
      say(`${C.gray}opening ${qw.PROFILE_NAME} in Windows Terminal · ${qw.quakeModeHint()}${C.reset}`);
      const res = spawnSync(wt, qw.launchArgs({ cwd: process.cwd() }), { stdio: 'inherit', windowsHide: false });
      process.exit(typeof res.status === 'number' ? res.status : 0);
    }
    const quake = require('./src/quake');
    const version = require('./package.json').version;
    const say = (line) => console.log(line);
    const ready = await quake.ensureGuake({ yes: Boolean(opts.yes), log: say });
    if (!ready.ok) {
      if (ready.reason === 'declined') process.exit(0);
      process.exit(1);
    }
    if (ready.installed) say(`${C.green}✓ Guake installed${C.reset}`);
    const wantsProfile = opts.setup === undefined ? true : Boolean(opts.setup);
    if (wantsProfile && (opts.repair || !quake.isSetup(version))) {
      const applied = quake.applyProfile({ version });
      if (applied.ok) {
        say(`${C.green}✓ Guake look applied${C.reset}${C.dim}${applied.backup ? ` (previous profile saved: ${applied.backup})` : ''}${C.reset}`);
      } else if (applied.reason !== 'guake-missing') {
        // A profile that would not import is reported, never retried in a loop.
        say(`${C.yellow}◆ Guake look not applied (${applied.reason})${C.reset}`);
      }
    }
    if (opts.setup) process.exit(0);
    const guakeBin = quake.findGuake() || 'guake';
    const run = (argv) => spawnSync(guakeBin, argv, { stdio: 'inherit' }).status || 0;
    if (opts.hide) process.exit(run(['--hide']));
    if (opts.toggle) process.exit(run(['--toggle-visibility']));
    if (opts.show) process.exit(run(['--show']));
    process.exit(run(quake.launchArgs({ cwd: process.cwd() })));
  });

// ── sessions — grid box view of server sessions ──────────────────────────
program
  .command('sessions')
  .description('List all server sessions in a grid box layout')
  .option('-l, --limit <n>', 'Max sessions to display', '20')
  .action(async (opts) => {
    const { server } = getConfig();
    try {
      const data = await fetchJson(`${server}/api/sessions`);
      let sessions = data.sessions || [];
      const limit = parseInt(opts.limit, 10) || 20;
      sessions = sessions.slice(0, limit);

      if (sessions.length === 0) {
        console.log(`${C.dim}No sessions found.${C.reset}`);
        return;
      }

      // Box width and layout
      const COLS = 2;
      const BOX_W = 44;
      const HALF_W = Math.floor((BOX_W - 3) / 2); // for two boxes side by side

      function pad(str, len) {
        str = String(str || '');
        if (str.length > len) return str.slice(0, len - 1) + '…';
        return str + ' '.repeat(len - str.length);
      }

      function boxTop(label) {
        return `${C.cyan}┌─${C.reset}${C.bold}${label}${C.reset}${C.cyan}${'─'.repeat(Math.max(1, HALF_W - label.length - 1))}┐${C.reset}`;
      }
      function boxMid() {
        return `${C.cyan}│${' '.repeat(HALF_W)}│${C.reset}`;
      }
      function boxRow(label, val) {
        const line = `${C.dim}${pad(label, 8)}${C.reset}${pad(val, HALF_W - 8)}`;
        return `${C.cyan}│${C.reset}${line}${C.cyan}│${C.reset}`;
      }
      function boxBot() {
        return `${C.cyan}└${'─'.repeat(HALF_W)}┘${C.reset}`;
      }

      console.log(`\n${C.bold}${C.magenta}  📦 haksterAi Sessions${C.reset} ${C.dim}— ${sessions.length} session(s)${C.reset}\n`);

      for (let i = 0; i < sessions.length; i += COLS) {
        const row = sessions.slice(i, i + COLS);
        const lines = [];

        // Top borders
        lines.push(row.map(s => boxTop(s.id.slice(0, 8))).join(' '));
        // ID row
        lines.push(row.map(s => boxRow('ID', s.id.slice(0, HALF_W - 9))).join(' '));
        // Provider
        lines.push(row.map(s => boxRow('PROV', s.provider || 'ollama')).join(' '));
        // Model
        lines.push(row.map(s => boxRow('MODEL', (s.model || '').slice(0, HALF_W - 9))).join(' '));
        // Title
        lines.push(row.map(s => boxRow('TITLE', (s.title || '(untitled)').slice(0, HALF_W - 9))).join(' '));
        // Updated
        const updated = (s) => {
          const ts = s.updated_at || s.created_at;
          if (!ts) return '—';
          const d = new Date(typeof ts === 'number' ? ts : Date.parse(ts));
          return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        };
        lines.push(row.map(s => boxRow('UPD', updated(s))).join(' '));
        // Msgs count if available
        lines.push(row.map(s => boxRow('MSGS', String(s.message_count || (s.messages ? s.messages.length : '—')))).join(' '));
        // Bottom borders
        lines.push(row.map(s => boxBot()).join(' '));

        for (const line of lines) console.log('  ' + line);
        console.log();
      }

      console.log(`${C.dim}  Use ${C.reset}${C.green}hakster resume <id>${C.reset}${C.dim} to continue a session${C.reset}`);
    } catch (err) {
      console.error(`Failed to fetch sessions: ${err.message}`);
      process.exit(1);
    }
  });

// ── resume — continue a saved session ──────────────────────────────────
program
  .command('resume <id>')
  .description('Resume a saved session by ID — loads its messages and opens the chat REPL')
  .option('-m, --model <model>', 'Model to use')
  .option('-p, --provider <name>', 'Provider')
  .action(async (id, opts) => {
    const { server } = getConfig();
    try {
      const sess = await fetchJson(`${server}/api/sessions/${id}`);
      if (!sess || sess.error) {
        console.error(`Session not found: ${id}`);
        process.exit(1);
      }
      const msgs = (sess.messages || [])
        .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map(m => ({ role: m.role, content: m.content }));
      saveHistory(msgs);
      console.log(`${C.green}✓${C.reset} Resumed session ${C.bold}${id.slice(0, 8)}${C.reset} — ${msgs.length} message(s) loaded into history`);
      if (sess.provider) console.log(`  Provider: ${sess.provider}`);
      if (sess.model) console.log(`  Model:    ${sess.model}`);
      // Re-launch the chat REPL; it auto-loads the history we just saved.
      const { spawn } = require('child_process');
      const args = [__filename, 'chat'];
      if (opts.model) args.push('--model', opts.model);
      if (opts.provider) args.push('--provider', opts.provider);
      const child = spawn(process.execPath, args, {
        stdio: 'inherit',
        env: { ...process.env, HAKSTER_SUPPRESS_INTRO: '1' },
      });
      child.on('exit', (code) => process.exit(code || 0));
    } catch (err) {
      console.error(`Failed to resume: ${err.message}`);
      process.exit(1);
    }
  });

// ── cockpit — open the web cockpit dashboard in a browser ───────────────────
program
  .command('cockpit')
  .description('Open the haksterAi web cockpit dashboard in your default browser')
  .option('--host <url>', 'Server host', null)
  .action(async (opts) => {
    const { exec } = require('child_process');
    const { server } = getConfig();
    const host = (opts.host || server || 'http://localhost:3579').replace(/\/$/, '');
    const url = `${host}/cockpit`;
    console.log(`${C.green}●${C.reset} Opening cockpit at ${C.cyan}${url}${C.reset}`);

    const platform = process.platform;
    let cmd;
    if (platform === 'darwin') cmd = `open ${JSON.stringify(url)}`;
    else if (platform === 'win32') cmd = `start "" ${JSON.stringify(url)}`;
    else cmd = `xdg-open ${JSON.stringify(url)}`;

    exec(cmd, (err) => {
      if (err) {
        console.log(`${C.yellow}⚠ Could not auto-open browser.${C.reset}`);
        console.log(`${C.dim}Open manually:${C.reset} ${C.cyan}${url}${C.reset}`);
        process.exit(0);
      }
    });
  });

// ── no args? launch the dashboard TUI ────────────────────────────────────
// Owner direction 2026-11-23: the OMP render with its live output panels is the
// one `hakster` opens. `hakster ui` opens this same dashboard, `hakster chat` the
// scrolling shell.
if (process.argv.length <= 2) {
  process.argv.push('tui');
}

// ── hakster claude — the Claude Code CLI, on this account's plan ──────────
// Intercepted here rather than in commander so every flag after `claude` is
// handed to the real binary untouched, including ones we do not know about.
// It runs with our base URL and the account key (no Anthropic sign-in) and
// carries the user's own MCP servers across (cli/src/managed-claude.js).
function _dispatch() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'claude') {
    return require('./src/managed-claude').runManagedClaude(argv.slice(1))
      .then((code) => process.exit(typeof code === 'number' ? code : 0))
      .catch((e) => { console.error('hakster claude:', (e && e.message) || e); process.exit(1); });
  }
  return program.parse();
}

// Do not dispatch a command until the paid-license check has completed.
if (_skipLicenseGate) _dispatch();
else _haksterLicenseGate()
  .then(_dispatch)
  .catch((e) => { console.error('License check failed:', e.message); process.exit(1); });
