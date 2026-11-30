'use strict';
/**
 * cpuGuard — the CPU guard that works in the background and says nothing in a
 * CLI.
 *
 * Owner, 2026-11-30: "the new cpu guard make work silently not show in others
 * clis mine users while agent is working do alerting and cutting cpu in
 * background not in cli leave the light heavy badge up top in cli".
 *
 * What it is, in order:
 *   1. SAMPLE   — one /proc/stat delta plus os.loadavg() every 15 s. Two file
 *                 reads a quarter-minute; it adds no measurable load of its own
 *                 and spawns no child process.
 *   2. CLASSIFY — the same thresholds the CLI badge uses (85 % / 1.0× cores in,
 *                 65 % / 0.8× out), so the badge at the top of the CLI and this
 *                 guard can never tell two stories. Load per core matters
 *                 because uninterruptible (disk) tasks count as load, so a hot
 *                 box with an idle CPU is still hot (CLAUDE.md §40.5's lesson).
 *   3. CONFIRM  — a new state must hold for two consecutive samples before it is
 *                 acted on, so a one-second spike never alerts.
 *   4. ALERT    — the owner's own health bot (private DM), rate-limited. NOT the
 *                 CLI and NOT a user's session: nothing here ever writes a
 *                 transcript line. Every crossing is also appended to
 *                 logs/cpu-guard.log, which is where the record lives.
 *   5. CUT      — while hot (or while the box is starved of memory),
 *                 `shouldDeferBackground()` is true and our own non-urgent
 *                 background work holds its next cycle instead of adding load
 *                 (the memory-bank check, the security audit, the docs scrape,
 *                 the web scan and the token-burn audit ask it first).
 *
 * Boundaries this module keeps:
 *   - It never kills, stops, restarts, reniced or reprioritises ANY process
 *     (CLAUDE.md §0, §37, §45). Cutting CPU here means "we do not start more
 *     work", never "we take a process down".
 *   - It never writes into another project (§16) — it only logs into this
 *     project's own logs/ directory.
 *   - It moves no model, route, provider, rate, plan or allowance (§19.3,
 *     §22.4, §26). It watches the box, that is all.
 *   - Nothing claimed without a reading (§10, §13): a machine with no readable
 *     CPU counter is `unknown`, which raises no alarm and defers nothing.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const SAMPLE_MS = 15 * 1000;

const THRESHOLDS = Object.freeze({
  hotPct: 85,
  coolPct: 65,
  hotLoadRatio: 1.0,   // load1 / cores
  coolLoadRatio: 0.8,
  confirmSamples: 2,
  alertCooldownMs: 10 * 60 * 1000,
  coolNoticeCooldownMs: 30 * 60 * 1000,
  // Memory pressure — "the guard to catch CPU etc." (owner, 2026-11-30). These
  // are floors, not trends: this box idles with ~14 % of swap in use, so swap
  // on its own must never hold background work. Only a genuinely starved box
  // (very little available RAM, or swap nearly full) counts as pressure.
  memCriticalPct: 12,     // MemAvailable as a share of total memory
  swapCriticalPct: 60,    // swap used as a share of swap total
  memAlertCooldownMs: 30 * 60 * 1000,
});

const LOG_MAX_BYTES = 256 * 1024;

function ghostHome() {
  if (process.env.HAKSTER_HOME) return process.env.HAKSTER_HOME;
  try {
    const autolearn = require('./agent/autolearn');
    if (typeof autolearn.resolveGhostHome === 'function') return autolearn.resolveGhostHome();
  } catch { /* fall through to the real home */ }
  return os.homedir();
}

function logPath() {
  return path.join(ghostHome(), 'haksterAi', 'logs', 'cpu-guard.log');
}

function appendLog(line) {
  try {
    const p = logPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, `${new Date().toISOString()} ${line}\n`);
    try {
      const st = fs.statSync(p);
      if (st.size > LOG_MAX_BYTES) {
        const kept = fs.readFileSync(p, 'utf8').split('\n').slice(-200);
        fs.writeFileSync(p, kept.join('\n'));
      }
    } catch { /* log trimming is best-effort */ }
  } catch { /* logging never breaks the guard */ }
}

// ── Readings ───────────────────────────────────────────────────────────────

function readCpuTimes() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n').find((l) => l.startsWith('cpu '));
    if (!line) return null;
    const p = line.trim().split(/\s+/).slice(1).map(Number);
    const [user, nice, system, idle, iowait, irq, softirq, steal] = p;
    const idleAll = (idle || 0) + (iowait || 0);
    const total = (user || 0) + (nice || 0) + (system || 0) + idleAll
      + (irq || 0) + (softirq || 0) + (steal || 0);
    return { total, idle: idleAll };
  } catch {
    return null;
  }
}

function readMemInfo() {
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => {
      const m = txt.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm'));
      return m ? Number(m[1]) : null;
    };
    const availKb = get('MemAvailable');
    const totalKb = get('MemTotal');
    const swapTotal = get('SwapTotal') || 0;
    const swapFree = get('SwapFree') || 0;
    return {
      availMb: availKb == null ? null : Math.round(availKb / 1024),
      totalMb: totalKb == null ? null : Math.round(totalKb / 1024),
      swapUsedMb: Math.max(0, Math.round((swapTotal - swapFree) / 1024)),
      swapTotalMb: swapTotal ? Math.round(swapTotal / 1024) : 0,
    };
  } catch {
    return { availMb: null, totalMb: null, swapUsedMb: null, swapTotalMb: null };
  }
}

const num = (v) => {
  const n = Number(v);
  return v == null || !Number.isFinite(n) ? null : n;
};

/** Classify one reading. `prevLevel` applies the cooler exit thresholds. */
function classify(reading, prevLevel = null) {
  const cpu = num(reading && reading.cpuPct);
  const ratio = num(reading && reading.loadPerCore);
  if (cpu == null && ratio == null) return 'unknown';
  const wasHot = prevLevel === 'hot';
  const hotCpu = cpu != null && cpu >= (wasHot ? THRESHOLDS.coolPct : THRESHOLDS.hotPct);
  const hotLoad = ratio != null && ratio >= (wasHot ? THRESHOLDS.coolLoadRatio : THRESHOLDS.hotLoadRatio);
  return hotCpu || hotLoad ? 'hot' : 'ok';
}

/**
 * Classify memory pressure from one reading. Kept separate from `classify` on
 * purpose: the CPU level must stay what the CLI badge shows (one story), so
 * memory is its own state that can hold background work without moving the
 * badge. `unknown` when memory could not be read — it holds nothing.
 */
function memoryPressure(reading) {
  const availPct = num(reading && reading.availPct);
  const swapPct = num(reading && reading.swapPct);
  if (availPct == null && swapPct == null) return 'unknown';
  const starved = availPct != null && availPct <= THRESHOLDS.memCriticalPct;
  const swapping = swapPct != null && swapPct >= THRESHOLDS.swapCriticalPct;
  return starved || swapping ? 'critical' : 'ok';
}

/** One measured sentence — for the log and the owner's DM, never a CLI. */
function sentence(kind, reading) {
  const bits = [];
  const cpu = num(reading && reading.cpuPct);
  const load1 = num(reading && reading.load1);
  const cores = num(reading && reading.cores);
  if (cpu != null) bits.push(`CPU ${Math.round(cpu)}%`);
  if (load1 != null) {
    bits.push(cores != null
      ? `load ${load1.toFixed(2)} on ${cores} cores`
      : `load ${load1.toFixed(2)}`);
  }
  const mem = num(reading && reading.availMb);
  if (mem != null) bits.push(`${mem} MB available`);
  const swapPct = num(reading && reading.swapPct);
  if (swapPct != null && swapPct >= 20) bits.push(`swap ${Math.round(swapPct)}%`);
  const readingText = bits.length ? bits.join(' · ') : 'CPU load';
  if (kind === 'hot') return `CPU guard: ${readingText} — heavy background work held`;
  if (kind === 'cooled') return `CPU guard: ${readingText} — cooled, background work resumed`;
  if (kind === 'mem-critical') return `CPU guard: memory pressure — ${readingText} — heavy background work held`;
  if (kind === 'mem-clear') return `CPU guard: memory pressure cleared — ${readingText} — background work resumed`;
  return `CPU guard: ${readingText}`;
}

// ── The guard ──────────────────────────────────────────────────────────────

function createCpuGuard(opts = {}) {
  const sampleMs = Math.max(1000, Number(opts.sampleMs) || SAMPLE_MS);
  const sampler = typeof opts.sampler === 'function' ? opts.sampler : null;
  const alert = typeof opts.alert === 'function' ? opts.alert : null;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  // Caller context is optional and injected: the probe passes nothing and gets
  // an empty list, so a test never opens the live database.
  const readActiveUsers = typeof opts.activeUsers === 'function' ? opts.activeUsers : () => [];

  let prevTimes = null;
  let level = 'unknown';
  let pending = null;             // { level, count }
  let memLevel = 'unknown';
  let memPending = null;          // { level, count }
  let lastReading = null;
  let lastAlertAt = 0;
  let lastCoolNoticeAt = 0;
  let lastMemAlertAt = 0;
  let lastChangeAt = null;
  let timer = null;
  let samples = 0;
  // Per-caller count of cycles held because the box was hot. This is the
  // reading that proves the guard is actually cutting CPU (§10, §13): a hold
  // that nobody can see is a claim, not a measurement.
  const deferred = Object.create(null);

  function readOnce() {
    if (sampler) return sampler();
    const times = readCpuTimes();
    let cpuPct = null;
    if (times && prevTimes) {
      const dTotal = times.total - prevTimes.total;
      const dIdle = times.idle - prevTimes.idle;
      if (dTotal > 0) cpuPct = Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));
    }
    if (times) prevTimes = times;
    const cores = os.cpus().length || 1;
    // Windows has no load average worth judging (os.loadavg() is [0,0,0]
    // there), so only the CPU percentage decides on that platform.
    const usingLoad = process.platform !== 'win32';
    const load1 = usingLoad ? os.loadavg()[0] : null;
    const mem = readMemInfo();
    const availPct = (mem.totalMb && mem.availMb != null)
      ? Math.round((mem.availMb / mem.totalMb) * 1000) / 10
      : null;
    const swapPct = (mem.swapTotalMb && mem.swapUsedMb != null)
      ? Math.round((mem.swapUsedMb / mem.swapTotalMb) * 1000) / 10
      : null;
    return {
      at: new Date().toISOString(),
      cpuPct,
      load1,
      cores,
      loadPerCore: load1 != null ? load1 / cores : null,
      availMb: mem.availMb,
      totalMb: mem.totalMb,
      availPct,
      swapUsedMb: mem.swapUsedMb,
      swapTotalMb: mem.swapTotalMb,
      swapPct,
    };
  }

  function fireAlert(kind, reading) {
    const text = sentence(kind, reading);
    if (!alert) return;
    try {
      const r = alert(kind, text, reading);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* alerting is best-effort and never breaks the sample loop */ }
  }

  function applyCpu(reading) {
    const next = classify(reading, level);
    if (next === level) {
      pending = null;
      return;
    }
    if (!pending || pending.level !== next) {
      pending = { level: next, count: 1 };
      return;
    }
    pending.count += 1;
    if (pending.count < THRESHOLDS.confirmSamples) return;

    const prev = level;
    pending = null;
    level = next;
    lastChangeAt = reading.at;
    const t = now();

    if (next === 'hot') {
      appendLog(`hot ${sentence('hot', reading)}`);
      if (t - lastAlertAt >= THRESHOLDS.alertCooldownMs) {
        lastAlertAt = t;
        fireAlert('hot', reading);
      }
    } else if (prev === 'hot') {
      appendLog(`cooled ${sentence('cooled', reading)}`);
      if (t - lastCoolNoticeAt >= THRESHOLDS.coolNoticeCooldownMs) {
        lastCoolNoticeAt = t;
        fireAlert('cooled', reading);
      }
    }
  }

  // Memory pressure keeps its own state on the same confirm rail, so a
  // low-memory hold never moves the CPU level the CLI badge shows. "Catch CPU
  // etc." (owner, 2026-11-30): a box that swaps hard is slow with an idle CPU,
  // and this is where that is caught — in the background, silently.
  function applyMem(reading) {
    const next = memoryPressure(reading);
    if (next === memLevel) {
      memPending = null;
      return;
    }
    if (!memPending || memPending.level !== next) {
      memPending = { level: next, count: 1 };
      return;
    }
    memPending.count += 1;
    if (memPending.count < THRESHOLDS.confirmSamples) return;

    const prev = memLevel;
    memPending = null;
    memLevel = next;
    const t = now();

    if (next === 'critical') {
      appendLog(`mem-critical ${sentence('mem-critical', reading)}`);
      if (t - lastMemAlertAt >= THRESHOLDS.memAlertCooldownMs) {
        lastMemAlertAt = t;
        fireAlert('mem-critical', reading);
      }
    } else if (prev === 'critical') {
      appendLog(`mem-clear ${sentence('mem-clear', reading)}`);
      fireAlert('mem-clear', reading);
    }
  }

  function sample() {
    samples += 1;
    const reading = readOnce();
    lastReading = reading;
    try { applyCpu(reading); } catch { /* one bad sample never stops the guard */ }
    try { applyMem(reading); } catch { /* one bad sample never stops the guard */ }
    return stateOf();
  }

  function shouldDeferBackground() {
    return level === 'hot' || memLevel === 'critical';
  }

  /** One-line hold for a named heavy background loop. Returns true when the
   *  caller must skip this cycle (and the hold is counted for the health
   *  reading). Never throws, so no loop can be broken by its own guard. */
  function holdIfBusy(name) {
    if (!shouldDeferBackground()) return false;
    noteDeferred(name);
    return true;
  }

  /** A background caller held this cycle because the box is hot. Returns its
   *  own running total, so the caller can log a real number. Never throws. */
  function noteDeferred(name) {
    const key = String(name || 'background');
    deferred[key] = (deferred[key] || 0) + 1;
    appendLog(`deferred ${key} (cpu ${level})`);
    return deferred[key];
  }

  function stateOf() {
    const held = Object.keys(deferred).reduce((n, k) => n + deferred[k], 0);
    const r = lastReading || {};
    return {
      level,
      hot: level === 'hot',
      samples,
      since: lastChangeAt,
      reading: lastReading,
      memory: {
        level: memLevel,
        availMb: r.availMb == null ? null : r.availMb,
        availPct: r.availPct == null ? null : r.availPct,
        swapUsedMb: r.swapUsedMb == null ? null : r.swapUsedMb,
        swapPct: r.swapPct == null ? null : r.swapPct,
      },
      defer: shouldDeferBackground(),
      thresholds: THRESHOLDS,
      sampleMs,
      deferred: { ...deferred },
      deferredTotal: held,
      activeUsers: readActiveUsers(),
      readOnly: true,
    };
  }

  function start() {
    if (timer) return { running: true, sampleMs };
    // Prime the CPU delta so the first real sample is a measurement, not a
    // guess: take a baseline reading, then start the interval.
    try { readOnce(); } catch { /* first sample will be unmeasured, honestly null */ }
    timer = setInterval(() => {
      try { sample(); } catch { /* one bad sample never stops the guard */ }
    }, sampleMs);
    try { if (typeof timer.unref === 'function') timer.unref(); } catch { /* Bun timers */ }
    // First classification a few seconds after boot, not on top of the burst.
    const kick = setTimeout(() => {
      try { sample(); } catch { /* ignore */ }
    }, 4000);
    try { if (typeof kick.unref === 'function') kick.unref(); } catch { /* ignore */ }
    appendLog(`guard started (${Math.round(sampleMs / 1000)} s sample, background only)`);
    return { running: true, sampleMs };
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    return stateOf();
  }

  return {
    start,
    stop,
    sample,
    state: stateOf,
    isHot: () => level === 'hot',
    isMemoryCritical: () => memLevel === 'critical',
    /** Background work asks this before starting a heavy cycle. True on a hot
     *  CPU/load or a starved box (memory pressure) — never on swap alone. */
    shouldDeferBackground,
    /** One-line hold for a named loop: true means skip this cycle. */
    holdIfBusy,
    /** Record that a named background caller held its cycle. */
    noteDeferred,
  };
}

// ── Who is on the box (owner-only context, never a trigger) ───────────────
// Each user's own machine — cores and memory reported by their client — is
// read here so the owner health route can show who was active when the box
// went hot. It is context for a reading, never a reason to hold anything, and
// it is read-only and cached for a minute. Any failure is an empty list.
let _usersCache = { at: 0, rows: [] };

function activeUsers() {
  const t = Date.now();
  if (t - _usersCache.at < 60 * 1000) return _usersCache.rows;
  let rows = [];
  try {
    const { getDb } = require('./db');
    const db = getDb();
    rows = db.prepare(`
      SELECT s.user_id AS userId,
             MAX(cc.cores) AS cores,
             MAX(cc.memory_gb) AS memoryGb,
             MAX(cc.device_type) AS deviceType
        FROM client_contexts cc
        JOIN sessions s ON cc.session_id = s.id
       WHERE cc.updated_at > (strftime('%s','now') - 900)
         AND s.user_id IS NOT NULL
       GROUP BY s.user_id
    `).all();
  } catch { rows = []; }
  _usersCache = { at: t, rows };
  return rows;
}

// ── One shared instance for the whole server ──────────────────────────────
// Its alert path is the owner's private health bot — never a CLI, never a
// user's session. If that module is unavailable the log is still written.
function defaultAlert(kind, text) {
  try {
    const bots = require('./telegramBots');
    if (typeof bots.sendHealthAlert === 'function') {
      const title = kind === 'hot' ? 'CPU GUARD · hot — background work held' : 'CPU GUARD · cooled';
      return bots.sendHealthAlert(`${title}\n${text}`);
    }
  } catch { /* no bot configured — the log line is the record */ }
  return null;
}

const cpuGuard = createCpuGuard({ alert: defaultAlert, activeUsers });

function startCpuGuard() {
  if (process.env.HK_CPU_GUARD === 'off') {
    appendLog('guard disabled by HK_CPU_GUARD=off');
    return { running: false, reason: 'disabled' };
  }
  return cpuGuard.start();
}

module.exports = {
  THRESHOLDS,
  classify,
  memoryPressure,
  sentence,
  createCpuGuard,
  activeUsers,
  cpuGuard,
  startCpuGuard,
};
