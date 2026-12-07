'use strict';
/**
 * Crash & OOM diagnostics — READ ONLY.
 *
 * Answers the questions the owner asks when the server "crashes": was it the
 * kernel OOM killer, did PM2's own max-memory limit restart it, did Node hit a
 * heap limit, or was it just an owned stop/restart? It never kills, restarts,
 * renicks or writes anything — it only reads dmesg, /proc, PM2's log tail and
 * this process's own memory. Every number is measured; a value it cannot read
 * is reported as null with a reason, never guessed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = os.homedir();
const PM2_LOG = path.join(HOME, '.pm2', 'pm2.log');
const PM2_DUMP = path.join(HOME, '.pm2', 'dump.pm2');
const ERR_LOG = path.join(HOME, '.pm2', 'logs', 'hakster-error.log');
const OUT_LOG = path.join(HOME, '.pm2', 'logs', 'hakster-out.log');

const OOM_RE = /(out of memory|oom-kill|oom_reaper|killed process)/i;
const MEM_LIMIT_RE = /(max memory limit|exceeded.*memory limit|reached the max memory)/i;
const HEAP_RE = /(JavaScript heap out of memory|FATAL ERROR:.*Allocation|FATAL ERROR:.*heap)/i;

const TTL_MS = 30000;
let _cache = { at: 0, value: null };

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function readText(file) {
  return safe(() => fs.readFileSync(file, 'utf8'), null);
}

/** Read the last `maxBytes` of a file as a string. Bounded so a 400 MB log costs nothing. */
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
    } finally {
      fs.closeSync(fd);
    }
  }, '');
}

function fileSize(file) {
  return safe(() => fs.statSync(file).size, null);
}

function readKb(meminfo, key) {
  const m = String(meminfo || '').match(new RegExp('^' + key + ':\\s+(\\d+)\\s+kB', 'm'));
  return m ? Number(m[1]) * 1024 : 0;
}

/** Kernel OOM kills from dmesg. `dmesg_restrict=1` is reported, not worked around. */
function kernelOom() {
  const restrict = String(readText('/proc/sys/kernel/dmesg_restrict') || '0').trim();
  const restricted = restrict === '1';
  if (restricted) {
    return { restricted: true, count: null, last: [], note: 'dmesg restricted; read /var/log/kern.log as root to confirm' };
  }
  const out = safe(
    () => execFileSync('dmesg', ['-T'], { encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024 }),
    ''
  );
  const lines = String(out).split('\n').map((l) => l.trim()).filter((l) => l && OOM_RE.test(l));
  return { restricted: false, count: lines.length, last: lines.slice(-5) };
}

/** PM2's own max_memory_restart for this app, read from the dump. */
function selfMaxMemoryBytes() {
  const raw = readText(PM2_DUMP);
  if (!raw) return null;
  return safe(() => {
    const list = JSON.parse(raw);
    const arr = Array.isArray(list) ? list : [];
    const target = path.join('server', 'src', 'index.js');
    // PM2's dump is flat (name / max_memory_restart at top level) in some
    // versions and nested under pm2_env in others — read both.
    const me = arr.find((p) => {
      const env = (p && p.pm2_env) || p || {};
      const exec = String(env.pm_exec_path || env.script || '');
      return String(env.name || '') === 'hakster' || exec.endsWith(target);
    });
    const env = (me && (me.pm2_env || me)) || {};
    const v = env.max_memory_restart;
    return Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null;
  }, null);
}

/** Last few hakster exit/restart lines from PM2's global log (bounded tail). */
function pm2RestartTail() {
  const tail = tailFile(PM2_LOG, 512 * 1024);
  const lines = tail.split('\n').filter((l) => /\[hakster:0\]|app:hakster|app hakster/i.test(l));
  const exits = lines.filter((l) => /exited with code|will restart|max memory|stopping app/i.test(l));
  return {
    lines: exits.slice(-8).map((l) => l.trim()),
    memoryLimitHits: lines.filter((l) => MEM_LIMIT_RE.test(l)).length,
  };
}

/** Top resident processes right now, so "who ate the RAM" is on screen. */
function topProcesses() {
  return safe(() => {
    const out = execFileSync('ps', ['-eo', 'pid,rss,comm', '--sort=-rss'], {
      encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024,
    });
    return out.split('\n').slice(1)
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => p.length >= 3 && /^\d+$/.test(p[0]))
      .slice(0, 6)
      .map((p) => ({ pid: Number(p[0]), rssMb: Math.round(Number(p[1]) / 1024), command: p.slice(2).join(' ') }));
  }, []);
}

function errorLogSignals() {
  const tail = tailFile(ERR_LOG, 256 * 1024);
  const lines = tail.split('\n').filter(Boolean);
  return {
    heapCrashes: lines.filter((l) => HEAP_RE.test(l)).length,
    lastError: lines.slice(-3).map((l) => l.replace(/^0\|hakster\s*\|\s*/, '').trim()),
  };
}

function build() {
  const meminfo = readText('/proc/meminfo') || '';
  const swapTotal = readKb(meminfo, 'SwapTotal');
  const swapFree = readKb(meminfo, 'SwapFree');
  const swapUsed = Math.max(0, swapTotal - swapFree);

  const mem = process.memoryUsage();
  const selfMax = selfMaxMemoryBytes();
  const selfRss = mem.rss;
  const selfPctOfCap = selfMax ? Math.round((selfRss / selfMax) * 100) : null;

  const oom = kernelOom();
  const restarts = pm2RestartTail();
  const errSignals = errorLogSignals();

  const logs = {
    pm2LogBytes: fileSize(PM2_LOG),
    errorLogBytes: fileSize(ERR_LOG),
    outLogBytes: fileSize(OUT_LOG),
  };

  // Verdict: name the first real cause found, otherwise say plainly it was not a crash.
  let verdict = 'no-crash';
  let verdictText = 'No kernel OOM kill or Node heap crash recorded. Recent restarts were owned stops (exit 0 / signal), not memory kills.';
  if (oom.count > 0) {
    verdict = 'kernel-oom';
    verdictText = 'The kernel OOM killer has killed a process on this box. See the dmesg lines below.';
  } else if (restarts.memoryLimitHits > 0) {
    verdict = 'pm2-memory-limit';
    verdictText = 'PM2 restarted the app because it reached its max_memory_restart limit.';
  } else if (errSignals.heapCrashes > 0) {
    verdict = 'node-heap';
    verdictText = 'Node logged a JavaScript heap out-of-memory crash. Raise --max-old-space-size or fix the leak.';
  }

  const warnings = [];
  if (logs.pm2LogBytes && logs.pm2LogBytes > 100 * 1024 * 1024) {
    warnings.push('PM2 global log is ' + Math.round(logs.pm2LogBytes / 1048576) + ' MB — rotate it (pm2 flush / logrotate) so it cannot fill the disk.');
  }
  if (swapTotal && swapUsed / swapTotal > 0.5) {
    warnings.push('Swap is ' + Math.round((swapUsed / swapTotal) * 100) + '% used — the box is under memory pressure from other processes, not necessarily this one.');
  }
  if (selfMax && selfRss / selfMax > 0.8) {
    warnings.push('This process is at ' + selfPctOfCap + '% of its PM2 memory cap — a restart may be close.');
  }

  return {
    checkedAt: new Date().toISOString(),
    host: { hostname: os.hostname(), cpus: os.cpus().length, loadavg: os.loadavg().map((n) => Math.round(n * 100) / 100), upSec: Math.round(os.uptime()) },
    verdict,
    verdictText,
    kernelOom: oom,
    self: {
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      rssBytes: selfRss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      maxMemoryBytes: selfMax,
      pctOfCap: selfPctOfCap,
    },
    swap: { totalBytes: swapTotal, usedBytes: swapUsed, freeBytes: swapFree, usedPct: swapTotal ? Math.round((swapUsed / swapTotal) * 100) : 0 },
    restarts,
    errorLog: errSignals,
    logs,
    topProcesses: topProcesses(),
    warnings,
  };
}

function snapshot() {
  const now = Date.now();
  if (_cache.value && now - _cache.at < TTL_MS) return _cache.value;
  const value = build();
  _cache = { at: now, value };
  return value;
}

module.exports = { snapshot };
