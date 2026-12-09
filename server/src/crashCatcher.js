'use strict';
/**
 * Crash catcher — mid-work crash evidence (added 2026-12-09).
 *
 * Why this exists
 * ---------------
 * `crashDiagnostics.js` explains a restart AFTER it happened, and it runs INSIDE
 * the server — so the one event it can never witness is the server's own death.
 * When the process is SIGKILLed or OOM-killed mid-run, every in-memory tracker
 * (`activeAgentRuns`, in-flight tool calls) vanishes with it, leaving the owner
 * with only "the CLI dropped". This module keeps the same facts on DISK, so the
 * next process (PM2 always starts one) can say exactly what was running, which
 * tool was in flight — including the bash command — and when the box went quiet.
 *
 * It also lets a standalone watchdog (`crashWatchdog.js`) read the same file to
 * catch a HANG (process alive, event loop stuck) that a reboot-based diagnosis
 * cannot see.
 *
 * Hard rules (CLAUDE.md §0, §64, §9/§23)
 * -------------------------------------
 *  - Never kills, restarts, renicks or signals anything. Read state, write own files.
 *  - Writes only under `server/data/crash-watch/` and `server/data/crash-reports/`
 *    (both under the git-ignored `server/data/`).
 *  - A recorded shell command is REDACTED before it is written: never a token, key,
 *    cookie or `NAME=secret` pair reaches the ledger or a report.
 *  - Every operation is wrapped so a failure here can never take the server down.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data', 'crash-watch');
const REPORT_DIR = path.join(__dirname, '..', 'data', 'crash-reports');
const LIVE_FILE = path.join(DATA_DIR, 'live-state.json');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');

const HEARTBEAT_MS = 10000;      // refresh live-state at most this often
const MAX_RUNS = 50;             // cap the persisted lists
const MAX_TOOLS = 50;
const MAX_CMD = 320;             // chars of a command we keep

// Self-kill command shapes — if one of these was the in-flight shell command when
// the box went quiet, the report names it as the likely cause (owner, 2026-12-09:
// "might be bash tools doing it").
const SELF_KILL_PATTERNS = [
  { name: 'pm2-restart', re: /\bpm2\s+(?:restart|reload|stop|delete|start)\b/i },
  { name: 'systemctl', re: /\bsystemctl\s+(?:restart|stop|kill)\b/i },
  { name: 'pkill', re: /\bpkill\b/i },
  { name: 'killall', re: /\bkillall\b/i },
  { name: 'kill', re: /(?:^|[\s;&|])kill\s+(?:-\w+\s+)?-?\d|\bkill\s+-9/i },
  { name: 'reboot', re: /\b(?:reboot|shutdown|poweroff)\b/i },
];

const _state = {
  started: false,
  startedAt: null,
  cleanStopped: false,
  cleanStopReason: null,
  runs: new Map(),   // id -> { id, userId, startedAt, phase, info }
  tools: new Map(),  // id -> { id, name, summary, startedAt }
  toolSeq: 0,
  lastFlushAt: 0,
  flushTimer: null,
  heartbeat: null,
};

function safe(fn, fallback) {
  try { return fn(); } catch (_) { return fallback; }
}

function ensureDirs() {
  safe(() => fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }));
  safe(() => fs.mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 }));
}

function nowIso() { return new Date().toISOString(); }

/** Redact anything secret-shaped from a command before it is stored. */
function redactCmd(raw) {
  let s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  // NAME=value where NAME looks secret-ish -> NAME=***
  s = s.replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASS|PASSWORD|PWD|BEARER|COOKIE|SESSION)[A-Z0-9_]*)\s*=\s*\S+/gi, '$1=***');
  // Bearer tokens, well-known key prefixes, long base64/hex blobs
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***');
  s = s.replace(/\b(?:sk|pk|ghp|gho|ghs|xox[baprs]|rk|AKIA)[A-Za-z0-9_\-]{6,}\b/g, (m) => m.slice(0, 4) + '***');
  s = s.replace(/\b[A-Fa-f0-9]{40,}\b/g, '***hex***');
  s = s.replace(/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, '***b64***');
  return s.slice(0, MAX_CMD);
}

function matchSelfKill(cmd) {
  for (const p of SELF_KILL_PATTERNS) if (p.re.test(cmd || '')) return p.name;
  return null;
}

function appendEvent(ev) {
  safe(() => {
    ensureDirs();
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(ev) + '\n', { mode: 0o600 });
  });
}

function readJson(file) {
  return safe(() => JSON.parse(fs.readFileSync(file, 'utf8')), null);
}

function writeJsonAtomic(file, obj) {
  safe(() => {
    ensureDirs();
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  });
}

function pidAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return false;
  try { process.kill(Number(pid), 0); return true; }
  catch (e) { return e && e.code === 'EPERM'; } // EPERM = alive, not ours
}

function liveSnapshot() {
  const runs = [..._state.runs.values()].slice(-MAX_RUNS);
  const tools = [..._state.tools.values()].slice(-MAX_TOOLS);
  return {
    pid: process.pid,
    ppid: process.ppid,
    hostname: os.hostname(),
    startedAt: _state.startedAt,
    updatedAt: Date.now(),
    updatedAtIso: nowIso(),
    cleanStopped: _state.cleanStopped,
    cleanStopReason: _state.cleanStopReason,
    node: process.version,
    runs,
    tools,
  };
}

function flush(force) {
  const now = Date.now();
  if (!force && now - _state.lastFlushAt < 1500) return;
  _state.lastFlushAt = now;
  if (_state.cleanStopped) return; // a stopping process does not overwrite its clean marker
  writeJsonAtomic(LIVE_FILE, liveSnapshot());
}

// ── Public: run lifecycle ───────────────────────────────────────────────────
function runStarted(id, userId, info) {
  safe(() => {
    const key = String(id || ('run-' + Date.now()));
    _state.runs.set(key, {
      id: key,
      userId: userId ? String(userId) : null,
      startedAt: Date.now(),
      phase: 'starting',
      info: info && typeof info === 'object' ? {
        cwd: info.cwd ? String(info.cwd).slice(0, 200) : undefined,
        clientMachine: info.clientMachine ? String(info.clientMachine).slice(0, 80) : undefined,
        lane: info.lane ? String(info.lane).slice(0, 40) : undefined,
      } : undefined,
    });
    appendEvent({ t: nowIso(), kind: 'run_start', id: key, userId: userId || null });
    flush(true);
  });
}

function runPhase(id, phase) {
  safe(() => {
    const r = _state.runs.get(String(id));
    if (r) { r.phase = String(phase || '').slice(0, 40); flush(false); }
  });
}

function runFinished(id, status) {
  safe(() => {
    const key = String(id);
    const r = _state.runs.get(key);
    const durMs = r ? Date.now() - r.startedAt : null;
    _state.runs.delete(key);
    appendEvent({ t: nowIso(), kind: 'run_finish', id: key, status: String(status || 'done'), durMs });
    flush(true);
  });
}

// ── Public: tool lifecycle (a shell command is the evidence we want) ────────
function toolStarted(name, args) {
  let id = null;
  safe(() => {
    _state.toolSeq += 1;
    id = 'tool-' + _state.toolSeq + '-' + Date.now();
    const isShell = name === 'exec_shell' || name === 'shell_bg' || /shell|exec|bash|run_command/i.test(String(name));
    const rawCmd = args && (args.command || args.cmd || args.script || '');
    _state.tools.set(id, {
      id,
      name: String(name || 'tool').slice(0, 40),
      summary: redactCmd(rawCmd) || null,
      isShell: !!isShell,
      selfKill: isShell ? matchSelfKill(String(rawCmd || '')) : null,
      startedAt: Date.now(),
    });
    if (isShell) {
      appendEvent({ t: nowIso(), kind: 'shell_start', id, name: String(name), cmd: redactCmd(rawCmd), selfKill: matchSelfKill(String(rawCmd || '')) });
    }
    flush(false);
  });
  return id;
}

function toolFinished(id, outcome) {
  safe(() => {
    if (!id) return;
    const t = _state.tools.get(String(id));
    _state.tools.delete(String(id));
    if (t && t.isShell) appendEvent({ t: nowIso(), kind: 'shell_finish', id, name: t.name, outcome: String(outcome || 'ok').slice(0, 40), durMs: Date.now() - t.startedAt });
    // Force, not throttle: a tool that finished must never linger on disk as
    // "in flight", or a later death would name an innocent, already-finished
    // command as the suspect (§13 — the record must be true, not plausible).
    flush(true);
  });
}

function noteCleanStop(reason) {
  safe(() => {
    _state.cleanStopped = true;
    _state.cleanStopReason = String(reason || 'shutdown').slice(0, 60);
    // Synchronous, immediate: PM2 only gives us ~1.2 s before a hard kill.
    writeJsonAtomic(LIVE_FILE, liveSnapshot());
    appendEvent({ t: nowIso(), kind: 'clean_stop', reason: _state.cleanStopReason });
  });
}

// ── Report building (shared with the standalone watchdog) ───────────────────
function tailFile(file, maxBytes) {
  return safe(() => {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    if (len <= 0) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  }, '');
}

function oomEvidence() {
  const restrict = String(safe(() => fs.readFileSync('/proc/sys/kernel/dmesg_restrict', 'utf8'), '0')).trim();
  if (restrict === '1') return { restricted: true, lines: [], note: 'dmesg restricted; read kern.log as root to confirm' };
  const out = safe(() => require('child_process').execFileSync('dmesg', ['-T'], { encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024 }), '');
  const lines = String(out).split('\n').map((l) => l.trim())
    .filter((l) => /(out of memory|oom-kill|oom_reaper|killed process)/i.test(l));
  return { restricted: false, lines: lines.slice(-6) };
}

function recentShellEvents() {
  return safe(() => {
    const tail = tailFile(EVENTS_FILE, 256 * 1024).split('\n').filter(Boolean).slice(-200);
    return tail.map((l) => safe(() => JSON.parse(l), null))
      .filter((e) => e && (e.kind === 'shell_start' || e.kind === 'shell_finish'))
      .slice(-8)
      .map((e) => ({ t: e.t, kind: e.kind, name: e.name, cmd: e.cmd, selfKill: e.selfKill, outcome: e.outcome }));
  }, []);
}

/**
 * Build a forensic report from a captured live-state that shows an unclean death.
 * Pure: writes nothing, returns the object.
 */
function buildReport(prev, meta) {
  const m = meta || {};
  const diedAt = Number(prev && prev.updatedAt) || null;
  const runs = Array.isArray(prev && prev.runs) ? prev.runs : [];
  const tools = Array.isArray(prev && prev.tools) ? prev.tools : [];
  const shellInFlight = [];
  for (const t of tools) {
    if (t && (t.isShell || t.summary)) {
      const cmd = t.summary || '';
      shellInFlight.push({
        name: t.name,
        command: cmd,
        selfKillPattern: t.selfKill || matchSelfKill(cmd),
        ranMs: diedAt && t.startedAt ? diedAt - t.startedAt : null,
      });
    }
  }

  const suspected = shellInFlight.find((s) => s.selfKillPattern) || null;

  let verdict, verdictText;
  if (m.kind === 'hang') {
    verdict = 'hung';
    verdictText = 'The process is still alive but its heartbeat stopped — the event loop is blocked (a synchronous tool, a stuck child, or swap thrash).';
  } else if (shellInFlight.length) {
    if (suspected) {
      verdict = 'killed-during-shell-tool';
      verdictText = `The process died while a shell tool was in flight, and that command matches a self-kill shape (${suspected.selfKillPattern}). A bash tool is the prime suspect.`;
    } else {
      verdict = 'died-during-shell-tool';
      verdictText = 'The process died while a shell tool was in flight. The recorded command is below — check whether it could have taken the box or the parent process down.';
    }
  } else if (runs.length) {
    verdict = 'died-during-work';
    verdictText = 'The process died mid-run with no shell command in flight (an uncaught fault, OOM, or an external SIGKILL).';
  } else {
    verdict = 'died-idle';
    verdictText = 'The process died while idle — no run and no tool was in flight. Nothing mid-work was lost, but the exit was unclean.';
  }

  return {
    kind: m.kind || 'mid-work-crash',
    detectedAt: nowIso(),
    detectedBy: m.detectedBy || 'next-boot',
    diedAt: diedAt ? new Date(diedAt).toISOString() : null,
    host: prev && prev.hostname ? prev.hostname : os.hostname(),
    deadPid: prev ? prev.pid : null,
    wasStartedAt: prev && prev.startedAt ? new Date(prev.startedAt).toISOString() : null,
    runForSec: diedAt && prev && prev.startedAt ? Math.round((diedAt - prev.startedAt) / 1000) : null,
    cleanStopped: !!(prev && prev.cleanStopped),
    verdict,
    verdictText,
    runs: runs.map((r) => ({
      id: r.id,
      userId: r.userId,
      phase: r.phase,
      startedAt: r.startedAt ? new Date(r.startedAt).toISOString() : null,
      ranSec: diedAt && r.startedAt ? Math.round((diedAt - r.startedAt) / 1000) : null,
      info: r.info || null,
    })),
    toolsInFlight: shellInFlight,
    suspectedToolKill: suspected,
    oom: oomEvidence(),
    recentShellEvents: recentShellEvents(),
  };
}

function reportBasename(report) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(REPORT_DIR, `crash-${stamp}-${report.verdict}`);
}

function writeReport(report) {
  let base = null;
  safe(() => {
    ensureDirs();
    base = reportBasename(report);
    fs.writeFileSync(base + '.json', JSON.stringify(report, null, 2), { mode: 0o600 });
    const md = [
      `# ${report.verdict} — ${report.detectedAt}`,
      '',
      `**Host:** ${report.host}   **Dead PID:** ${report.deadPid}   **Detected by:** ${report.detectedBy}`,
      `**Died at:** ${report.diedAt || 'unknown'}   **Ran for:** ${report.runForSec != null ? report.runForSec + ' s' : 'unknown'}`,
      '',
      `**Verdict:** ${report.verdictText}`,
      '',
      '## Runs in flight',
      report.runs.length ? report.runs.map((r) => `- ${r.id} · user ${r.userId || '?'} · ${r.phase} · ran ${r.ranSec ?? '?'}s · ${r.info && r.info.cwd || ''}`).join('\n') : '_none_',
      '',
      '## Tools in flight',
      report.toolsInFlight.length ? report.toolsInFlight.map((t) => `- **${t.name}**${t.selfKillPattern ? ' ⚠ self-kill shape: ' + t.selfKillPattern : ''} · ran ${t.ranMs ?? '?'}ms\n  \`${t.command}\``).join('\n') : '_none_',
      '',
      '## OOM evidence',
      report.oom.restricted ? '_dmesg restricted_' : (report.oom.lines.length ? report.oom.lines.map((l) => '- ' + l).join('\n') : '_no kernel OOM line found_'),
      '',
      '## Recent shell events',
      report.recentShellEvents.length ? report.recentShellEvents.map((e) => `- ${e.t} ${e.kind} ${e.name || ''}${e.selfKill ? ' ⚠ ' + e.selfKill : ''} ${e.cmd ? '\`' + e.cmd + '\`' : ''}${e.outcome ? ' -> ' + e.outcome : ''}`).join('\n') : '_none_',
      '',
    ].join('\n');
    fs.writeFileSync(base + '.md', md, { mode: 0o600 });
  });
  return base;
}

/** Telegram alert (best-effort, never throws, never blocks the caller). */
function sendAlert(report) {
  safe(() => {
    const short = [
      `💥 ${report.verdict} on ${report.host}`,
      report.verdictText,
      report.runs.length ? `${report.runs.length} run(s) in flight` : '',
      report.suspectedToolKill ? `suspect: ${report.suspectedToolKill.command}` : (report.toolsInFlight[0] ? `tool: ${report.toolsInFlight[0].name} ${report.toolsInFlight[0].command || ''}` : ''),
    ].filter(Boolean).join('\n').slice(0, 900);
    // Inside the server the bots are up; standalone uses the report CLI.
    let sent = false;
    try {
      const tg = require('./telegramBots');
      if (tg && typeof tg.sendDeployStatus === 'function') {
        Promise.resolve(tg.sendDeployStatus(short)).catch(() => {});
        sent = true;
      }
    } catch (_) { /* not inside the server, or bots down */ }
    if (!sent) {
      const script = path.join(__dirname, '..', 'scripts', 'telegram-report.js');
      if (fs.existsSync(script)) {
        const child = require('child_process').spawn(process.execPath, [script, '--role', 'coder', '--stdin'], { stdio: ['pipe', 'ignore', 'ignore'] });
        child.on('error', () => {});
        try { child.stdin.end(short); } catch (_) {}
      }
    }
  });
}

// ── Boot diagnosis: the guaranteed path (PM2 always starts a process) ──────
function diagnosePreviousRun(prev) {
  if (!prev || typeof prev !== 'object') return null;
  if (prev.pid && Number(prev.pid) === process.pid) return null;   // same process, not a crash
  if (prev.cleanStopped) return null;                              // owned stop — not a crash
  const hadWork = (Array.isArray(prev.runs) && prev.runs.length) || (Array.isArray(prev.tools) && prev.tools.length);
  // Verify the old pid is really gone (a still-running duplicate is not a crash).
  const stillAlive = pidAlive(prev.pid);
  if (stillAlive) return null;
  const report = buildReport(prev, { kind: hadWork ? 'mid-work-crash' : 'died-idle', detectedBy: 'next-boot' });
  const base = writeReport(report);
  sendAlert(report);
  appendEvent({ t: nowIso(), kind: 'boot_diagnosis', verdict: report.verdict, report: base });
  return { report, base };
}

// ── Public: start ───────────────────────────────────────────────────────────
function start() {
  safe(() => {
    if (_state.started) return;
    _state.started = true;
    _state.startedAt = Date.now();
    _state.cleanStopped = false;
    ensureDirs();
    // 1) Read what the PREVIOUS process left behind, BEFORE we overwrite it.
    const prev = readJson(LIVE_FILE);
    // 2) Write our own clean slate immediately.
    writeJsonAtomic(LIVE_FILE, liveSnapshot());
    // 3) Diagnose the previous death (if any) — off the hot path.
    safe(() => setImmediate(() => safe(() => diagnosePreviousRun(prev), null)));
    // 4) Heartbeat so a hang is visible to the standalone watchdog.
    _state.heartbeat = setInterval(() => safe(() => flush(true), null), HEARTBEAT_MS);
    if (_state.heartbeat && _state.heartbeat.unref) _state.heartbeat.unref();
  });
}

function snapshot() {
  return safe(() => {
    const live = readJson(LIVE_FILE);
    const reports = safe(() => fs.readdirSync(REPORT_DIR).filter((f) => f.endsWith('.json')).sort().slice(-10), []);
    return { live, recentReports: reports };
  }, null);
}

module.exports = {
  start,
  runStarted,
  runPhase,
  runFinished,
  toolStarted,
  toolFinished,
  noteCleanStop,
  snapshot,
  // shared helpers for the standalone watchdog
  _internal: { buildReport, writeReport, sendAlert, readJson, pidAlive, LIVE_FILE, REPORT_DIR, redactCmd, matchSelfKill },
};
