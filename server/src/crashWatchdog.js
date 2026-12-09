'use strict';
/**
 * Crash watchdog — standalone, READ-ONLY observer for a mid-work death or hang.
 *
 * `crashCatcher` writes the live state from inside the server. This process is
 * independent of the server, so it can still see that state when the server
 * itself is gone or frozen. It never starts, stops, signals or restarts
 * anything — it reads, writes a report, and alerts (CLAUDE.md §0, §64).
 *
 *   node server/src/crashWatchdog.js            # one check, then exit
 *   node server/src/crashWatchdog.js --watch    # check every 30 s until stopped
 *   node server/src/crashWatchdog.js --watch --interval 60
 *
 * Exit codes: 0 healthy / already reported, 1 death or hang detected, 2 usage.
 *
 * Detection (only one of these can be true at a time):
 *   - hang : recorded pid is ALIVE but its heartbeat is older than the limit
 *            (default 3 × heartbeat = 30 s → use 45 s of slack).
 *   - dead : recorded pid is GONE and the state is not marked cleanStopped —
 *            a redundant path to the boot diagnosis, useful when PM2 is not
 *            restarting the app (owner stopped pm2, crash-loop gave up).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const cc = require('./crashCatcher');

const { readJson, pidAlive, buildReport, writeReport, sendAlert, LIVE_FILE, REPORT_DIR } = cc._internal;

const DEDUPE_FILE = path.join(REPORT_DIR, '.last-alert');
const DEFAULT_INTERVAL = 30;         // seconds between checks in --watch
const HANG_AFTER_MS = 45000;         // 4.5 heartbeats missed

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

function readDedupe() {
  try { return String(fs.readFileSync(DEDUPE_FILE, 'utf8')).trim(); } catch (_) { return ''; }
}

function writeDedupe(key) {
  try {
    fs.mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(DEDUPE_FILE, key, { mode: 0o600 });
  } catch (_) { /* best effort */ }
}

/** One check. Returns { state, report?, base? }. */
function check() {
  const live = readJson(LIVE_FILE);
  if (!live || typeof live !== 'object') return { state: 'no-state' };
  if (live.cleanStopped) return { state: 'clean', live };

  const pid = live.pid;
  const alive = pidAlive(pid);
  const ageMs = Date.now() - (Number(live.updatedAt) || 0);
  const key = `${pid}:${live.updatedAt}`;

  if (alive) {
    if (ageMs <= HANG_AFTER_MS) return { state: 'healthy', live, ageMs };
    if (readDedupe() === key) return { state: 'hang-reported', live, ageMs };
    const report = buildReport(live, { kind: 'hang', detectedBy: 'watchdog' });
    const base = writeReport(report);
    sendAlert(report);
    writeDedupe(key);
    return { state: 'hang', live, ageMs, report, base };
  }

  // pid gone, not clean → it died unclean. The boot path usually caught this;
  // only report here if that pid never got a report (dedupe protects us).
  if (readDedupe() === key) return { state: 'dead-reported', live, ageMs };
  const hadWork = (Array.isArray(live.runs) && live.runs.length) || (Array.isArray(live.tools) && live.tools.length);
  const report = buildReport(live, { kind: hadWork ? 'mid-work-crash' : 'died-idle', detectedBy: 'watchdog' });
  const base = writeReport(report);
  sendAlert(report);
  writeDedupe(key);
  return { state: 'dead', live, ageMs, report, base };
}

function print(result) {
  switch (result.state) {
    case 'no-state': console.log('crash-watch: no live state yet (server has not started with crashCatcher)'); break;
    case 'clean': console.log(`crash-watch: clean (pid ${result.live.pid} recorded a clean stop)`); break;
    case 'healthy': console.log(`crash-watch: healthy (pid ${result.live.pid}, heartbeat ${Math.round(result.ageMs / 1000)}s old)`); break;
    case 'hang': console.log(`crash-watch: ⚠ HUNG (pid ${result.live.pid}, heartbeat ${Math.round(result.ageMs / 1000)}s old) → ${result.base}.md`); break;
    case 'dead': console.log(`crash-watch: ✗ DIED (pid ${result.live.pid}) → ${result.base}.md\n  ${result.report.verdictText}`); break;
    case 'hang-reported': console.log(`crash-watch: hang already reported (pid ${result.live.pid})`); break;
    case 'dead-reported': console.log(`crash-watch: death already reported (pid ${result.live.pid})`); break;
    default: console.log('crash-watch: ' + result.state);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: node server/src/crashWatchdog.js [--once|--watch] [--interval SEC]');
    process.exit(0);
  }
  const watch = argv.includes('--watch');
  const interval = Math.max(10, Number(argValue(argv, '--interval')) || DEFAULT_INTERVAL) * 1000;

  if (!watch) {
    const r = check();
    print(r);
    process.exit(r.state === 'hang' || r.state === 'dead' ? 1 : 0);
  }

  console.log(`crash-watch: watching ${LIVE_FILE} every ${interval / 1000}s on ${os.hostname()} (never kills anything)`);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try { print(check()); } catch (e) { console.log('crash-watch: check failed — ' + (e && e.message)); }
    await sleep(interval);
  }
}

main().catch((e) => { console.error('crash-watch fatal:', e && e.message); process.exit(2); });
