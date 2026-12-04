'use strict';

/**
 * winner-watch scheduler — keeps the forward-looking candidate record running.
 *
 * `scripts/winner-watch.cjs` discovers Solana candidates, keeps an append-only
 * registry and writes one measured snapshot per token per pass. That record is
 * what makes a *future* winner comparable with the state that preceded the move
 * (`scripts/winner-paths.cjs` reads it back). Run by hand it is a snapshot; run
 * on a timer it is tracking.
 *
 * The pass is spawned — never `execFileSync`. A synchronous child freezes this
 * process's event loop and the router marks the app DOWN after two 2.5 s probes
 * (measured 2026-12-04). One pass at a time, hard-killed if it overruns.
 *
 * Reads public data and writes only its own files (`data/winner-watch/`), its
 * own log (`logs/winner-watch.log`) — no wallet, no key, no execution path, and
 * it never restarts anything (CLAUDE.md §10, §13, §16, §37, §45).
 * `WINNER_WATCH=off` disables the schedule.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'winner-watch.cjs');
const LOG = path.join(ROOT, 'logs', 'winner-watch.log');

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_DELAY_MS = 45 * 1000;
const RUN_TIMEOUT_MS = 8 * 60 * 1000;
const LOG_MAX_BYTES = 512 * 1024;
const PASS_LIMIT = 30;

let _timer = null;
let _intervalMs = DEFAULT_INTERVAL_MS;
let _nextRunAt = null;
let _running = false;

const state = {
  runs: 0,
  skipped: 0,
  lastRunAt: null,
  lastEndedAt: null,
  lastExitCode: null,
  lastSummary: null,
  lastError: null,
  enabled: true,
};

function logLine(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);
    const st = fs.statSync(LOG);
    if (st.size > LOG_MAX_BYTES) {
      const lines = fs.readFileSync(LOG, 'utf8').split('\n');
      fs.writeFileSync(LOG, lines.slice(-1500).join('\n') + '\n');
    }
  } catch { /* logging must never break the schedule */ }
}

/** The one line from a pass that says what it actually did. */
function summaryLine(out) {
  const m = out.match(/Registry\s+(\d+)\s+tokens[^\n]*/i);
  const brief = out.match(/Brief:\s*(\S+)/i);
  const head = out.split('\n').find((l) => /Winner watch\s+—/i.test(l));
  const parts = [];
  if (head) parts.push(head.replace(/^.*?Winner watch/i, 'Winner watch').trim());
  if (m) parts.push(m[0].trim());
  if (brief) parts.push(brief[0].trim());
  return parts.join(' · ') || 'pass finished';
}

function runOnce() {
  return new Promise((resolve) => {
    if (_running) {
      state.skipped += 1;
      resolve({ skipped: true, reason: 'previous pass still running' });
      return;
    }
    if (!fs.existsSync(SCRIPT)) {
      state.lastError = 'script missing: scripts/winner-watch.cjs';
      logLine(`SKIP ${state.lastError}`);
      resolve({ skipped: true, reason: state.lastError });
      return;
    }

    _running = true;
    state.runs += 1;
    state.lastRunAt = new Date().toISOString();

    let out = '';
    let settled = false;
    const child = spawn(process.execPath, [SCRIPT, `--limit=${PASS_LIMIT}`], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const killer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, RUN_TIMEOUT_MS);
    if (typeof killer.unref === 'function') killer.unref();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      _running = false;
      state.lastEndedAt = new Date().toISOString();
      resolve(result);
    };

    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });

    child.on('error', (e) => {
      state.lastError = e.message;
      logLine(`FAIL spawn error: ${e.message}`);
      finish({ ok: false, error: e.message });
    });

    child.on('close', (code, signal) => {
      state.lastExitCode = code;
      const summary = summaryLine(out);
      state.lastSummary = summary;
      if (code === 0) {
        state.lastError = null;
        logLine(`OK ${summary}`);
      } else {
        const tail = out.trim().split('\n').slice(-3).join(' | ');
        state.lastError = signal ? `killed (${signal})` : `exit ${code}: ${tail}`.slice(0, 400);
        logLine(`FAIL ${state.lastError}`);
      }
      finish({ ok: code === 0, code, signal, summary });
    });
  });
}

function start({ intervalMs } = {}) {
  if (process.env.WINNER_WATCH === 'off') {
    state.enabled = false;
    return { running: false, disabled: true };
  }
  if (_timer) return { running: true, alreadyScheduled: true, intervalMs: _intervalMs };

  _intervalMs = Math.max(10 * 60 * 1000, Number(intervalMs) || DEFAULT_INTERVAL_MS);

  const tick = async () => {
    try { await runOnce(); } catch { /* recorded in state.lastError */ }
    _nextRunAt = new Date(Date.now() + _intervalMs).toISOString();
    _timer = setTimeout(tick, _intervalMs);
    if (typeof _timer.unref === 'function') _timer.unref();
  };

  // First pass shortly after boot — the server's own boot work comes first.
  _nextRunAt = new Date(Date.now() + FIRST_DELAY_MS).toISOString();
  _timer = setTimeout(tick, FIRST_DELAY_MS);
  if (typeof _timer.unref === 'function') _timer.unref();

  return { running: true, intervalMs: _intervalMs };
}

function stop() {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  return { running: false };
}

function status() {
  return {
    enabled: state.enabled,
    scheduled: Boolean(_timer),
    intervalMs: _intervalMs,
    nextRunAt: _nextRunAt,
    running: _running,
    ...state,
  };
}

function health() {
  return {
    ok: state.enabled ? state.lastExitCode === null || state.lastExitCode === 0 : true,
    ...status(),
  };
}

module.exports = { start, stop, runOnce, status, health, LOG, SCRIPT, DEFAULT_INTERVAL_MS };
