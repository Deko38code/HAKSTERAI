'use strict';

const os = require('os');

/**
 * Run gate — bounds how many agent turns run at the same time, and how many
 * turns one account may run at once.
 *
 * Why this exists (measured on this Dell, 2026-11-26): one claude-cli turn
 * costs about 635 MB — 247 MB for `claude -p` plus 388 MB for the six core MCP
 * servers it starts (filesystem, phantom, hakster, sqlite, memory,
 * sequential-thinking — ~80 MB each). The box has 7.8 GB with ~2.6 GB already
 * held by the other services and the desktop, so the fifth concurrent turn is
 * what pushes it into swap — and once it swaps, every session lags, not just
 * the extra one. That is the "lagging with multiple users" report.
 *
 * Queuing the excess keeps the turns that ARE running fast, instead of making
 * them all slow. Nothing here decides what a turn does: no model, route,
 * provider, plan or allowance is involved (CLAUDE.md §19.3, §22.4, §26) — the
 * gate only decides *when* a turn may start.
 *
 * Fairness rules:
 *   - FIFO by arrival, so nobody is starved by luck.
 *   - One account may hold at most `maxPerUser` slots; a head-of-line account
 *     already at its cap is skipped so it cannot block other users.
 *   - A waiter that never gets a slot is rejected with `queue-timeout` rather
 *     than hanging forever (§10: a held request is reported, never faked).
 */

/**
 * How many turns this machine can actually hold.
 * Derived from the hardware at boot — literals, not environment variables, so
 * a stray env change cannot quietly raise the ceiling (CLAUDE.md §22.4's
 * spirit: closed values, not tunables).
 */
function deriveLimits(opts = {}) {
  const cores = Number(opts.cpus) > 0 ? Number(opts.cpus) : 2;
  const memMb = Number(opts.totalMemMb) > 0 ? Number(opts.totalMemMb) : 4096;

  // A turn is memory-heavy but only bursty on CPU. Holding roughly one turn
  // per two cores keeps the event loop responsive while MCP children start.
  const byCores = Math.max(1, Math.floor(cores / 2) + 1);
  // ~700 MB per turn, and never spend the last 2 GB the rest of the box needs
  // (PM2 services, desktop, the operator's own session).
  const byMemory = Math.max(1, Math.floor((memMb - 2048) / 700));

  return {
    maxConcurrent: Math.max(1, Math.min(4, byCores, byMemory)),
    // Two surfaces (CLI + a browser tab) is a real workflow; three at once from
    // one account is a runaway loop.
    maxPerUser: 2,
  };
}

// ── Pressure-aware calm mode (2026-11-30) ──────────────────────────────────
// The derived ceiling is what the box can hold on a quiet day. "Hard use" is
// the other half: a CLI session already compiling, a backup running, a build
// in flight. Starting another 635 MB turn into that turns a slow box into a
// swapped one. So the gate reads the host's actual load, available memory and
// swap use at admission time and holds the ceiling *below* its base while the
// box is under pressure. It only ever lowers the number — the derived cap stays
// the hard ceiling — so a calm box behaves exactly as before, and no model,
// route, provider, plan or allowance is involved (CLAUDE.md §19.3, §22.4, §26).
const PRESSURE_SAMPLE_MS = 5000;

function readMemInfo() {
  try {
    const txt = require('fs').readFileSync('/proc/meminfo', 'utf8');
    const get = (k) => {
      const m = txt.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm'));
      return m ? Number(m[1]) : null;
    };
    const availKb = get('MemAvailable');
    const swapTotalKb = get('SwapTotal') || 0;
    const swapFreeKb = get('SwapFree') || 0;
    return {
      availMb: availKb == null ? null : Math.round(availKb / 1024),
      swapUsedMb: Math.max(0, Math.round((swapTotalKb - swapFreeKb) / 1024)),
      swapTotalMb: Math.round(swapTotalKb / 1024),
    };
  } catch {
    return { availMb: null, swapUsedMb: 0 };
  }
}

/**
 * The rule itself, with no host read of its own: given one reading, say how the
 * box is classified. `calm` keeps the base ceiling; `guarded` drops one slot;
 * `constrained` runs a single turn. Thresholds are measured against what this
 * host carries: ~7.8 GB total with the other PM2 services and the desktop
 * already holding ~2.6 GB, so 1.8 GB available is the point where another turn
 * starts trading swap for throughput. Pure, so a probe can pin the exact
 * thresholds — including the swap-watermark condition — instead of trusting the
 * live host to happen to sit in the interesting state.
 */
function classifyPressure({ loadPerCore = 0, availMb = Infinity, swapUsedMb = 0, swapTotalMb = 0 } = {}) {
  const swapPressure = swapTotalMb > 0 ? swapUsedMb / swapTotalMb : 0;

  let mode = 'calm';
  if (loadPerCore >= 1.75 || availMb < 1000) mode = 'constrained';
  else if (loadPerCore >= 1.0 || availMb < 1800 || (swapPressure >= 0.5 && availMb < 2600)) mode = 'guarded';

  return { mode, swapPressure };
}

/** Read the box once and classify it with the rule above. */
function samplePressure(env = {}) {
  const cores = Number(env.cpus) > 0 ? Number(env.cpus) : (os.cpus().length || 2);
  const loadPerCore = os.loadavg()[0] / cores;
  const mem = readMemInfo();
  const availMb = mem.availMb == null ? Math.round(os.freemem() / 1048576) : mem.availMb;
  const swapUsedMb = mem.swapUsedMb;
  const swapTotalMb = mem.swapTotalMb || 0;

  // ── Swap USED is a watermark, not a reading of current pressure (2026-12-12) ──
  // Pages a past spike pushed into swap are not reclaimed just because memory
  // freed up, so a box that has been up for days can sit on gigabytes of cold
  // swap while MemAvailable is comfortably high. A flat `swapUsedMb > 1024`
  // therefore latched this Dell into `constrained` permanently: measured that
  // day with load/core 0.24, 5,091 MB available and 2,527 MB idle swap, the
  // derived ceiling of 3 was cut to 1, so every turn after the first queued for
  // the whole 5-minute window and failed as "all agent slots are busy" — what
  // reads to the operator as the server timing out. Swap now counts as pressure
  // only when it is BOTH a large share of the swap area AND paired with
  // genuinely short available memory: the moment it would actually matter to a
  // new 635 MB turn. Nothing here changes the ceiling itself, only when it
  // applies (CLAUDE.md §19.3, §22.4, §26 are untouched).
  const { mode, swapPressure } = classifyPressure({ loadPerCore, availMb, swapUsedMb, swapTotalMb });

  return {
    mode,
    loadPerCore: Math.round(loadPerCore * 100) / 100,
    availMb,
    swapUsedMb,
    swapTotalMb,
    swapPressure: Math.round(swapPressure * 100) / 100,
    sampledAt: new Date().toISOString(),
  };
}

/** The ceiling actually in force: never above the base, never below one turn. */
function effectiveLimit(base, pressure) {
  const ceiling = Math.max(1, Number(base) || 1);
  const mode = pressure && pressure.mode;
  if (mode === 'constrained') return 1;
  if (mode === 'guarded') return Math.max(1, ceiling - 1);
  return ceiling;
}

function createRunGate(opts = {}) {
  const derived = deriveLimits({ cpus: opts.cpus, totalMemMb: opts.totalMemMb });
  const maxConcurrent = Math.max(1, Number(opts.maxConcurrent) || derived.maxConcurrent);
  const maxPerUser = Math.max(1, Number(opts.maxPerUser) || derived.maxPerUser);
  const maxWaitMs = Number(opts.maxWaitMs) > 0 ? Number(opts.maxWaitMs) : 300000;
  const sampleMs = Number(opts.sampleMs) > 0 ? Number(opts.sampleMs) : PRESSURE_SAMPLE_MS;
  const env = { cpus: opts.cpus, totalMemMb: opts.totalMemMb };
  // A probe may inject its own sampler so the pressure paths are deterministic;
  // production leaves it null and reads the real host.
  const sampler = typeof opts.sampler === 'function' ? opts.sampler : null;

  let active = 0;
  const perUser = new Map(); // userId -> slots held
  const queue = [];          // [{ userId, resolve, reject, at, timer }]
  let tick = null;           // pressure-recovery timer (ref'd only while queued)

  let lastSample = { at: 0, value: null };
  function pressure() {
    if (sampler) {
      try { return sampler(); } catch { return { mode: 'calm' }; }
    }
    const now = Date.now();
    if (!lastSample.value || now - lastSample.at >= sampleMs) {
      lastSample = { at: now, value: samplePressure(env) };
    }
    return lastSample.value;
  }

  function effectiveMax() {
    return effectiveLimit(maxConcurrent, pressure());
  }

  function state() {
    const p = pressure();
    return {
      active,
      queued: queue.length,
      maxConcurrent,
      effectiveMaxConcurrent: effectiveLimit(maxConcurrent, p),
      maxPerUser,
      maxWaitMs,
      pressure: p,
    };
  }

  function canGrant(userId) {
    if (active >= effectiveMax()) return false;
    if (userId && (perUser.get(userId) || 0) >= maxPerUser) return false;
    return true;
  }

  function grant(waiter) {
    if (waiter.timer) clearTimeout(waiter.timer);
    active += 1;
    if (waiter.userId) perUser.set(waiter.userId, (perUser.get(waiter.userId) || 0) + 1);

    let released = false;
    const release = () => {
      // Idempotent: `close` and our own finally can both fire.
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      if (waiter.userId) {
        const left = (perUser.get(waiter.userId) || 1) - 1;
        if (left <= 0) perUser.delete(waiter.userId);
        else perUser.set(waiter.userId, left);
      }
      pump();
    };
    waiter.resolve(release);
  }

  /** Hand out free slots to the earliest waiters that fit. */
  function pump() {
    let granted = true;
    while (granted && active < effectiveMax()) {
      granted = false;
      for (let i = 0; i < queue.length; i += 1) {
        const w = queue[i];
        if (canGrant(w.userId)) {
          queue.splice(i, 1);
          grant(w);
          granted = true;
          break;
        }
      }
    }
    // Nothing is waiting, so the recovery timer must not hold the process open.
    if (queue.length === 0 && tick && tick.unref) tick.unref();
  }

  /**
   * Take a slot. Resolves with an idempotent `release`; rejects with
   * `code: 'queue-timeout'` if no slot opened up within `maxWaitMs`.
   * `onQueued` is called once, only when the caller actually has to wait — it
   * is a UI hook and a throw inside it never breaks the gate.
   */
  function acquire(opts2 = {}) {
    const userId = opts2.userId ? String(opts2.userId) : null;
    const onQueued = typeof opts2.onQueued === 'function' ? opts2.onQueued : null;

    return new Promise((resolve, reject) => {
      if (canGrant(userId)) {
        grant({ userId, resolve, reject, timer: null });
        return;
      }

      const waiter = { userId, resolve, reject, at: Date.now(), timer: null };
      waiter.timer = setTimeout(() => {
        const i = queue.indexOf(waiter);
        if (i >= 0) queue.splice(i, 1);
        if (queue.length === 0 && tick && tick.unref) tick.unref();
        const err = new Error('All agent slots are busy right now. Please try again in a moment.');
        err.code = 'queue-timeout';
        reject(err);
      }, maxWaitMs);
      if (waiter.timer.unref) waiter.timer.unref();
      queue.push(waiter);
      // Somebody is waiting on pressure to ease, so the recovery timer must
      // stay alive until they are served.
      if (tick && tick.ref) tick.ref();

      if (onQueued) {
        try {
          onQueued({
            position: queue.length,
            ahead: queue.length - 1,
            active,
            maxConcurrent,
            effectiveMax: effectiveMax(),
          });
        } catch { /* the caller's UI hook must never break admission */ }
      }
    });
  }

  // When the box calms down, a waiter should not have to wait for someone else
  // to finish first — the ceiling it was queued against just got wider. This
  // tick only re-checks while the queue is non-empty, and it is unref'd so it
  // never holds the process open.
  if (opts.tick !== false) {
    tick = setInterval(() => { if (queue.length) pump(); }, Math.min(sampleMs, 5000));
    if (tick.unref) tick.unref();
  }

  return { acquire, state };
}

// ── One shared instance for the whole server ──────────────────────────────
// index.js and providers.js both admit through this, so the ceiling is one
// number for the process: an agent run and a web chat turn compete for the same
// slots instead of each holding its own private budget.
const agentRunGate = createRunGate({
  cpus: os.cpus().length,
  totalMemMb: Math.round(os.totalmem() / 1048576),
});

module.exports = { createRunGate, deriveLimits, samplePressure, classifyPressure, effectiveLimit, agentRunGate };
