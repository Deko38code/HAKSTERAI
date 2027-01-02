'use strict';
/**
 * Server build sync — keeps the running API process on the same code as the
 * page build it serves.
 *
 * 2026-11-16 (owner): "can u fix split to be in sync". Page builds already
 * refresh themselves the moment a new one lands (dist/index.html carries a
 * build id and every tab polls /api/version). The server half did not: any
 * change under server/src only took effect after a manual `pm2 restart`, so a
 * freshly built page could sit in front of an old API for hours.
 *
 * This module closes that gap the same way Junkalot does it — apply while the
 * box is idle, never during live work:
 *
 *  - at boot it stamps every .js file under server/src (names + sizes + mtimes);
 *  - a cheap check (5 s cache) says whether the files on disk still match;
 *  - when they do not match, the process waits until it is genuinely idle
 *    (no request has been open longer than the stream threshold, and nothing
 *    has been streaming for a quiet window) and then exits cleanly, letting
 *    pm2's autorestart bring it back on the new code.
 *
 * 2026-12-27 (owner): "fix our server not update while any cli is active, only
 * on start up". The 2026-11-24 gate held a queued build for as long as ANY CLI
 * was attached, and the TUI polls /api/tui/status every 3 s — so one terminal
 * left open overnight meant server code only ever applied at the next start.
 * The hold is now on the WORK, not on the presence of a session:
 *
 *  - a turn is counted from its first byte (TURN_PATHS below), so a restart can
 *    never land inside the opening seconds of /api/agent/run, which the old
 *    LONG_REQUEST_MS delay left exposed. A turn that has already produced
 *    output cannot be replayed by the CLI (useAgentStream.js resends only a turn
 *    that produced nothing), so this is the line that must never be crossed;
 *  - a poll is not work. A refused poll is already handled client-side as
 *    "server went away — reconnecting" (useAgentStream.js waitForServer), so an
 *    idle CLI attached to the box no longer blocks it from picking up new code.
 *
 * Safety rails, deliberately conservative:
 *  - never within the first 90 s after boot;
 *  - never while any long-lived request (SSE/CLI/chat stream) is open;
 *  - never while an agent turn is in flight, counted from its first byte;
 *  - never until a full quiet window has passed since the last one closed;
 *  - one attempt only per process, and every attempt is logged and announced;
 *  - a manual owner route can apply it immediately when the operator asks.
 *
 * Nothing here reads or writes config, and it never touches another process —
 * it only ends its own process, which pm2 is configured to restart.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SRC_DIR = __dirname;
const STAMP_TTL_MS = 5000;
const LONG_REQUEST_MS = 5000;   // a request open this long is live work
const QUIET_MS = 180000;        // idle this long before we apply (was 60 s)
const MIN_UPTIME_MS = 90000;    // never apply in the first 90 s
// 2027-01-02 (owner): "fix this restarting issue ... it does it when cli is
// active too". While a CLI session is attached, an apply also waits until no
// turn has run for this long. An attached-but-unused terminal still ages out
// of the window, so the 2026-12-27 fix (a terminal left open must never hold
// an update for ever) stays intact.
const TURN_QUIET_MS = 600000;  // 10 min of no turns while a CLI is attached
// Kept for reporting only: the activity strip counts "active CLI" sessions from
// the same window, and /api/version shows `cliAttached`. Since 2026-12-27 an
// attached CLI no longer holds an apply — a live TURN does (TURN_PATHS).
const CLI_ATTACH_MS = 25000;    // a CLI tab is attached if seen this recently

// The endpoints that carry a real agent turn. Counted from the moment the
// request arrives, not after LONG_REQUEST_MS: a turn that has already printed
// output cannot be replayed by the client, so the opening seconds must count as
// live work. Paths are matched exactly (plus a query string); a prefix check
// would sweep in every /api/agent/* status route, and those are not work.
const TURN_PATHS = [
  '/api/agent/run',
  '/api/chat',
  '/api/chat/stream',
  '/api/generate',
  '/api/media/run',
  '/api/provider/v1/chat/completions',
  '/v1/chat/completions',
];
const TICK_MS = 15000;
const EXIT_DELAY_MS = 1500;

const BOOT = {
  at: Date.now(),
  iso: new Date().toISOString(),
  pid: process.pid,
  stamp: null, // filled on first compute below
};

let stampCache = { at: 0, stamp: null, files: [] };
let inflight = 0;
let longLived = 0;
let lastLongEnd = Date.now();
let turnsActive = 0;
let lastTurnEnd = Date.now();
let lastCliSeen = 0;
let applying = false;
let lastApply = null;
let timer = null;

function listSourceFiles(dir = SRC_DIR, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      listSourceFiles(full, out);
    } else if (ent.isFile() && (ent.name.endsWith('.js') || ent.name.endsWith('.cjs')) && !ent.name.includes('.bak')) {
      out.push(full);
    }
  }
  return out;
}

// The live applet, build-history recorder and stability monitor live under
// dev/ and are loaded by this process. Watching them here means a fix to the
// applet itself ships the same way every other server change does — when the
// box is idle, in the background, with no manual restart.
const EXTRA_SOURCE_DIRS = [
  path.join(__dirname, '..', '..', 'dev', 'applet'),
  path.join(__dirname, '..', '..', 'dev', 'build-history', 'lib'),
];

function computeStamp() {
  if (Date.now() - stampCache.at < STAMP_TTL_MS && stampCache.stamp) return stampCache;
  const files = listSourceFiles();
  for (const dir of EXTRA_SOURCE_DIRS) listSourceFiles(dir, files);
  const hash = crypto.createHash('sha256');
  const details = [];
  for (const full of files.sort()) {
    let st;
    try { st = fs.statSync(full); } catch (_) { continue; }
    const rel = path.relative(SRC_DIR, full);
    hash.update(rel + ':' + st.size + ':' + Math.round(st.mtimeMs) + '\n');
    details.push({ file: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
  }
  stampCache = { at: Date.now(), stamp: hash.digest('hex').slice(0, 16), files: details };
  return stampCache;
}

// Captured at require time — i.e. the exact code this process was started with.
// This must happen before any later deploy so a change is always detectable.
BOOT.stamp = computeStamp().stamp;

function bootStamp() {
  return BOOT.stamp;
}

/** Files newer than this process started — the ones a restart would pick up. */
function pendingFiles() {
  const { files } = computeStamp();
  return files.filter((f) => f.mtime > BOOT.at).map((f) => f.file).slice(0, 40);
}

function status() {
  const current = computeStamp();
  const pending = pendingFiles();
  return {
    serverBuild: BOOT.iso,
    serverPid: BOOT.pid,
    startedAt: BOOT.iso,
    sourceStamp: bootStamp(),
    currentStamp: current.stamp,
    stale: current.stamp !== bootStamp() || pending.length > 0,
    pendingFiles: pending,
    pendingCount: pending.length,
    inflight,
    longLived,
    secondsSinceLongRequest: Math.max(0, Math.round((Date.now() - lastLongEnd) / 1000)),
    cliAttached: cliAttached(),
    turnsActive,
    secondsSinceCliSeen: lastCliSeen ? Math.max(0, Math.round((Date.now() - lastCliSeen) / 1000)) : null,
    holdReason: holdReason(),
    idle: isIdle(),
    applying,
    lastApply,
  };
}

/**
 * A CLI session is attached when the TUI has polled /api/tui/status inside the
 * attach window. The server calls noteCliSeen() from that route; nothing here
 * inspects processes. A dead CLI ages out on its own after CLI_ATTACH_MS.
 */
function noteCliSeen() {
  lastCliSeen = Date.now();
}

function cliAttached() {
  return lastCliSeen > 0 && (Date.now() - lastCliSeen) < CLI_ATTACH_MS;
}

/** Whether a request path carries a real agent turn (see TURN_PATHS). */
function isTurnPath(p) {
  const s = String(p || '');
  for (const t of TURN_PATHS) {
    if (s === t || s.startsWith(t + '?')) return true;
  }
  return false;
}

/** When the last piece of live work finished — a stream or a turn, whichever is later. */
function lastWorkEnd() {
  return Math.max(lastLongEnd, lastTurnEnd);
}

// ── Runs the crash-catcher knows are still live (added 2026-12-29) ──────────
// A turn request is not the only shape of live work. The agent can be running
// from a caller whose turn request already returned (CLI lane, queued steer,
// background run), and a restart then cuts a run the client cannot replay —
// which reads to the owner as "the server keeps stopping". Measured today:
// three restarts 7-11 min apart, each with a run stuck in the "starting"
// phase (crash-reports/2026-12-29T07-22, -07-29, -07-41). The run list is
// already on disk in crash-watch/live-state.json, so this reads it rather than
// adding a second source of truth. Cached briefly: status() is called by
// /api/version on every poll, and this must stay cheap. Runs older than
// RUN_STALE_MS are ignored so an abandoned entry can never hold an apply for
// ever (the apply is best-effort; the owner can always force it).
const RUN_LIVE_TTL_MS = 2000;
const RUN_STALE_MS = 15 * 60 * 1000;
let runCache = { at: 0, count: 0 };

function liveRunCount() {
  const now = Date.now();
  if (now - runCache.at < RUN_LIVE_TTL_MS) return runCache.count;
  let count = 0;
  try {
    const snap = require('./crashCatcher').snapshot();
    const runs = snap && snap.live && Array.isArray(snap.live.runs) ? snap.live.runs : [];
    count = runs.filter((r) => r && typeof r.startedAt === 'number' && now - r.startedAt < RUN_STALE_MS).length;
  } catch (_) { count = 0; }
  runCache = { at: now, count };
  return count;
}

/** Why an apply is being held, for the status payload and the log. */
function holdReason() {
  if (turnsActive > 0) return 'agent turn in progress';
  if (liveRunCount() > 0) return 'agent run in flight';
  if (longLived > 0) return 'live request open';
  if (Date.now() - BOOT.at < MIN_UPTIME_MS) return 'booting';
  if (cliAttached() && Date.now() - lastTurnEnd < TURN_QUIET_MS) return 'CLI session active — turns in the last 10 min';
  if (Date.now() - lastWorkEnd() < QUIET_MS) return 'quiet window';
  return null;
}

function isIdle() {
  // An agent turn is live work whatever it has printed so far: a restart here
  // would cut a turn the CLI cannot replay. This is the hold that matters.
  if (turnsActive > 0) return false;
  if (liveRunCount() > 0) return false;   // a run the client cannot replay
  if (longLived > 0) return false;
  if (Date.now() - BOOT.at < MIN_UPTIME_MS) return false;
  // An attached but idle CLI is not work (2026-12-27): it polls, its poll
  // survives a restart, and holding for it meant nothing ever applied while a
  // terminal was open.
  //
  // 2027-01-02: a CLI that is actually being USED is work. Applying 60 s after
  // a turn ended landed the restart inside the same working session — the
  // socket died, a turn that had already printed output cannot be replayed by
  // the client, and the owner saw "operation timed out". So while a CLI session
  // is attached the box must also be turn-quiet for TURN_QUIET_MS.
  if (cliAttached() && Date.now() - lastTurnEnd < TURN_QUIET_MS) return false;
  return Date.now() - lastWorkEnd() >= QUIET_MS;
}

/**
 * Express middleware: counts requests and, separately, the ones that stay open
 * long enough to be a live stream (SSE chat/CLI/agent run).
 */
function track() {
  return function serverBuildTracker(req, res, next) {
    // The applet's own status stream is a read-only telemetry feed, not live
    // work. Counting it as long-lived would keep `idle` false for as long as
    // any browser tab is open, and updates would never apply in the background.
    if (req.path === '/api/applet/stream' || req.path === '/api/applet/status') return next();
    // /api/ping is the browser's liveness probe (2026-12-31). It carries no
    // work to lose, so it must never be counted as a live request — otherwise a
    // slow moment makes the page ask whether the server is down and the answer
    // is "in flight", which is the very feedback loop it exists to break.
    if (req.path === '/api/ping') return next();
    // Same reasoning for the workspace file watcher (/api/workspace/<id>/watch):
    // a dashboard tab holds it open for as long as the tab exists, so counting it
    // as live work meant an open tab alone kept server code from ever applying
    // (found 2026-12-27 while fixing the CLI-attach gate). It watches files; it
    // has no output to lose, and the client re-opens it when it reconnects.
    if (/^\/api\/workspace\/[^/]+\/watch$/.test(req.path)) return next();
    inflight++;
    // A turn counts from its first byte. LONG_REQUEST_MS below still classifies
    // any other slow stream as live work, but a turn never waits for it.
    const isTurn = isTurnPath(req.path);
    if (isTurn) turnsActive++;
    let marked = false;
    let settled = false;   // close and finish can both fire; count each request once
    const markTimer = setTimeout(() => {
      if (!res.writableEnded) {
        marked = true;
        longLived++;
      }
    }, LONG_REQUEST_MS);
    if (markTimer.unref) markTimer.unref();
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(markTimer);
      inflight = Math.max(0, inflight - 1);
      if (marked) {
        marked = false;
        longLived = Math.max(0, longLived - 1);
        lastLongEnd = Date.now();
      }
      if (isTurn) {
        turnsActive = Math.max(0, turnsActive - 1);
        lastTurnEnd = Date.now();
      }
    };
    res.on('close', done);
    res.on('finish', done);
    next();
  };
}

// Only ever end this process when something is there to bring it back. Under
// pm2 (autorestart true) that is guaranteed; a hand-started `npm run server`
// has no supervisor, so it is refused rather than left dead.
function supervised() {
  return !!(process.env.pm_id || process.env.PM2_HOME || process.env.pm_exec_path);
}

function applyNow(reason, notify, opts = {}) {
  if (applying) return { ok: false, reason: 'already applying' };
  if (!supervised()) return { ok: false, reason: 'not running under pm2 — restart it manually to pick up server changes' };
  applying = true;
  lastApply = { at: new Date().toISOString(), reason };
  const st = status();
  const msg = 'hakster: applying server update while idle (' + st.pendingCount + ' file(s)' +
    (st.pendingFiles.length ? ': ' + st.pendingFiles.slice(0, 6).join(', ') : '') + ') — ' +
    'the process restarts on the new code. Reason: ' + reason + '.';
  console.log('[server-build] ' + msg);
  if (typeof notify === 'function') {
    try { notify(msg); } catch (_) { /* a notice must never block the apply */ }
  }
  setTimeout(() => {
    try {
      // Last look before leaving. A turn can arrive inside this delay window,
      // and a turn cut here has no second chance on the client (it only resends
      // a turn that produced nothing). The auto-apply stands down and the next
      // tick tries again; an explicit owner apply (opts.force) still goes.
      if (!opts.force) {
        const live = status();
        if (live.turnsActive > 0 || live.longLived > 0 || liveRunCount() > 0
            || (cliAttached() && Date.now() - lastTurnEnd < TURN_QUIET_MS)) {
          applying = false;
          lastApply = { at: new Date().toISOString(), reason, cancelled: live.holdReason || 'work started' };
          console.log('[server-build] apply cancelled — ' + (live.holdReason || 'live work') + ' started inside the exit window');
          return;
        }
      }
      // Mark this exit as owned before leaving, exactly as the graceful SIGINT
      // path does — a deploy must never be read back as a crash by the
      // watchdog (§45.5, §50). Lazy require so this module keeps no load-time
      // dependency on the catcher; it can never block the restart.
      try { require('./crashCatcher').noteCleanStop('server-build'); } catch (_) {}
      // Own process only. pm2 (autorestart: true) starts it again on the new code.
      process.exit(0);
    } catch (_) {
      try { process.kill(process.pid, 'SIGTERM'); } catch (_) {}
    }
  }, EXIT_DELAY_MS);
  return { ok: true, applying: true, status: st };
}

function tick(notify) {
  if (applying) return;
  const st = status();
  if (!st.stale) return;
  if (!st.idle) return;
  applyNow('idle auto-apply', notify);
}

function startAutoApply(opts = {}) {
  if (timer) return;
  timer = setInterval(() => tick(opts.notify), TICK_MS);
  if (timer.unref) timer.unref();
  console.log('[server-build] auto-apply armed — server code changes apply when the box is idle');
}

module.exports = {
  track,
  status,
  isIdle,
  noteCliSeen,
  cliAttached,
  applyNow,
  startAutoApply,
  BOOT,
  isTurnPath,
  _constants: { LONG_REQUEST_MS, QUIET_MS, TURN_QUIET_MS, MIN_UPTIME_MS, CLI_ATTACH_MS, TICK_MS, TURN_PATHS },
};
