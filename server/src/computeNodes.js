'use strict';
/**
 * computeNodes — per-user instance cores: how much of each user's own box is
 * lent to our work, and how much of OUR box that user may occupy.
 *
 * Owner, 2026-11-30: "have codex make a script for each user to have how
 * innstance core and use ours and there cpu ram to help give powerback to
 * ours".
 *
 * The shape of the answer:
 *   • Every CLI box already reports its own `cores` and `memory_gb` when it
 *     registers (client_contexts, joined to sessions for the account — see
 *     cli/src/machine-registry.js). That measured capacity is the only input;
 *     nothing here is guessed (§10).
 *   • A per-user policy says how much of that box may be lent (`share`,
 *     `maxCores`, `maxRamGb`, always leaving `reserveCores` free for the user)
 *     and how many of OUR cores their server-side work may occupy
 *     (`maxOurCores`). The sum is the "instance core" for that user.
 *   • `plan()` computes the instance per user. `powerReturnedCores` is the work
 *     that can run on the user's box instead of ours — that is the power given
 *     back. `ourAllowanceCores` is the ceiling their work may take from us,
 *     which is what stops one user from eating the primary.
 *   • `shouldOffload()` is true only when our CPU guard says the box is hot
 *     AND at least one enabled node has spare instance cores. It is a signal
 *     for background work; it never kills, stops or reprioritises a process
 *     (CLAUDE.md §0, §37, §45).
 *
 * Boundaries: this module writes only this project's own
 * `server/data/compute-nodes.json` and `server/data/compute-offload.jsonl`
 * (mode 600), reads the shared DB read-only, and never writes into Junkalot,
 * PhantomIDE or another project (§16). It moves no model, route, provider,
 * rate, plan or allowance (§19.3, §22.4, §26).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const POLICY_FILE = process.env.COMPUTE_NODES_FILE || path.join(DATA_DIR, 'compute-nodes.json');
const LEDGER_FILE = process.env.COMPUTE_OFFLOAD_FILE || path.join(DATA_DIR, 'compute-offload.jsonl');

const POLICY_DEFAULTS = Object.freeze({
  enabled: true,
  share: 0.5,          // fraction of the user's box we may use
  reserveCores: 1,     // cores always left free for the user themselves
  maxCores: null,      // hard ceiling on their loaned cores
  maxRamGb: null,      // hard ceiling on their loaned RAM
  maxOurCores: null,   // ceiling on cores of OUR box their work may use
});

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const num = (v) => {
  const n = Number(v);
  return v == null || !Number.isFinite(n) ? null : n;
};

function round1(n) {
  return Math.round(n * 10) / 10;
}

// ── Policy file ────────────────────────────────────────────────────────────

function emptyPolicy() {
  return { version: 1, updatedAt: null, users: {}, measured: {} };
}

function loadPolicy() {
  try {
    const raw = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return emptyPolicy();
    return {
      version: raw.version || 1,
      updatedAt: raw.updatedAt || null,
      users: raw.users && typeof raw.users === 'object' ? raw.users : {},
      measured: raw.measured && typeof raw.measured === 'object' ? raw.measured : {},
    };
  } catch {
    return emptyPolicy();
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
}

/**
 * Merge a policy update for one user and persist it. Additive by construction:
 * a field that is not passed is left exactly as it was, and a user that already
 * exists is never dropped (§55's append-only spirit applied to policy).
 */
function setUserPolicy(userId, patch = {}) {
  const id = String(userId || '').trim();
  if (!id) throw new Error('userId is required');
  const policy = loadPolicy();
  const prev = policy.users[id] && typeof policy.users[id] === 'object' ? policy.users[id] : {};
  const next = { ...POLICY_DEFAULTS, ...prev };
  for (const key of Object.keys(POLICY_DEFAULTS)) {
    if (!(key in patch)) continue;
    if (patch[key] === null) { next[key] = null; continue; }
    if (key === 'enabled') { next[key] = !!patch[key]; continue; }
    const n = num(patch[key]);
    if (n == null) continue;
    if (key === 'share') next[key] = clamp(n, 0.1, 0.9);
    else if (key === 'reserveCores') next[key] = Math.max(0, Math.floor(n));
    else next[key] = Math.max(0, n);
  }
  policy.users[id] = next;
  policy.updatedAt = new Date().toISOString();
  writeAtomic(POLICY_FILE, `${JSON.stringify(policy, null, 2)}\n`);
  return { userId: id, policy: next };
}

/** Save the measured allocation snapshot (what the script computed). */
function saveMeasured(rows) {
  const policy = loadPolicy();
  policy.measured = {};
  for (const r of rows) {
    policy.measured[r.userId] = {
      device: r.device,
      cores: r.cores,
      memoryGb: r.memoryGb,
      instanceCores: r.instanceCores,
      instanceRamGb: r.instanceRamGb,
      ourAllowanceCores: r.ourAllowanceCores,
      powerReturnedCores: r.powerReturnedCores,
      seenAt: r.seenAt,
    };
  }
  policy.updatedAt = new Date().toISOString();
  writeAtomic(POLICY_FILE, `${JSON.stringify(policy, null, 2)}\n`);
  return policy.measured;
}

// ── Measured boxes (read-only) ─────────────────────────────────────────────

/**
 * The newest machine each account has registered, from the shared DB. Returns
 * one row per user id. Nothing is written; a DB that cannot be read yields an
 * empty list rather than an invented box (§10).
 */
function readUserBoxes(db) {
  let database = db;
  if (!database) {
    try { database = require('./db').getDb(); } catch { return []; }
  }
  if (!database) return [];
  let rows = [];
  try {
    rows = database.prepare(`
      SELECT cc.device_model AS device, cc.cores AS cores, cc.memory_gb AS memoryGb,
             cc.os_name AS os, cc.updated_at AS seenAt, s.user_id AS userId
      FROM client_contexts cc
      JOIN sessions s ON cc.session_id = s.id
      WHERE cc.cores IS NOT NULL AND s.user_id IS NOT NULL
      ORDER BY cc.updated_at DESC
    `).all();
  } catch {
    return [];
  }
  const byUser = new Map();
  for (const r of rows) {
    const id = String(r.userId);
    if (byUser.has(id)) continue;   // rows are newest-first: keep the newest box
    byUser.set(id, {
      userId: id,
      device: r.device || 'unknown box',
      os: r.os || null,
      cores: Math.max(1, Math.floor(num(r.cores) || 1)),
      memoryGb: num(r.memoryGb),
      seenAt: num(r.seenAt) ? new Date(Number(r.seenAt) * 1000).toISOString() : null,
    });
  }
  // Owner-only labels; the self view never carries another user's email.
  try {
    const users = database.prepare('SELECT id, email FROM users').all();
    const label = new Map(users.map((u) => [String(u.id), u.email || null]));
    for (const box of byUser.values()) box.email = label.get(box.userId) || null;
  } catch { /* labels are best-effort */ }
  return [...byUser.values()];
}

// ── The allocation ─────────────────────────────────────────────────────────

/** Instance cores for one measured box under its policy. */
function allocate(box, policy = POLICY_DEFAULTS, ourCores = os.cpus().length || 1, activeUsers = 1) {
  const p = { ...POLICY_DEFAULTS, ...(policy || {}) };
  const cores = Math.max(1, Math.floor(num(box.cores) || 1));
  const ram = num(box.memoryGb);
  const share = clamp(num(p.share) == null ? POLICY_DEFAULTS.share : num(p.share), 0.1, 0.9);
  const reserve = Math.max(0, Math.floor(num(p.reserveCores) == null ? POLICY_DEFAULTS.reserveCores : num(p.reserveCores)));

  const usable = Math.max(0, cores - reserve);
  let instanceCores = Math.floor(usable * share);
  if (num(p.maxCores) != null) instanceCores = Math.min(instanceCores, Math.floor(num(p.maxCores)));
  if (p.enabled === false) instanceCores = 0;
  instanceCores = Math.max(0, instanceCores);

  let instanceRamGb = null;
  if (ram != null) {
    instanceRamGb = round1(ram * share);
    if (num(p.maxRamGb) != null) instanceRamGb = Math.min(instanceRamGb, num(p.maxRamGb));
    instanceRamGb = Math.max(0, instanceRamGb);
  }

  const perUser = Math.max(1, Math.floor(ourCores / Math.max(1, activeUsers)));
  let ourAllowanceCores = num(p.maxOurCores) != null
    ? Math.min(perUser, Math.max(1, Math.floor(num(p.maxOurCores))))
    : perUser;

  return {
    enabled: p.enabled !== false,
    share,
    reserveCores: reserve,
    instanceCores,
    instanceRamGb,
    ourAllowanceCores,
    // The cores that heavy work can run on THEIR box instead of ours.
    powerReturnedCores: instanceCores,
  };
}

/** Compute the plan for every measured user, plus the primary's own capacity. */
function plan({ db } = {}) {
  const policy = loadPolicy();
  const boxes = readUserBoxes(db);
  const ourCores = os.cpus().length || 1;
  const activeUsers = Math.max(1, boxes.filter((b) => (policy.users[b.userId] || {}).enabled !== false).length);
  const rows = boxes.map((box) => {
    const p = policy.users[box.userId] || POLICY_DEFAULTS;
    const a = allocate(box, p, ourCores, activeUsers);
    return { ...box, ...a };
  });
  return {
    ourCores,
    ourMemGb: round1(os.totalmem() / 1073741824),
    activeUsers,
    users: rows,
    updatedAt: policy.updatedAt,
  };
}

/** One user's own numbers only — safe for that user to read (§25 allow-list). */
function selfPlan(userId, { db } = {}) {
  const id = String(userId || '');
  if (!id) return null;
  const full = plan({ db });
  const row = full.users.find((u) => u.userId === id);
  if (!row) return null;
  return {
    ourCores: full.ourCores,
    ourMemGb: full.ourMemGb,
    device: row.device,
    cores: row.cores,
    memoryGb: row.memoryGb,
    instanceCores: row.instanceCores,
    instanceRamGb: row.instanceRamGb,
    share: row.share,
    enabled: row.enabled,
    // Deliberately NOT included: other users, their emails, or emails at all.
  };
}

// ── Offload signal ─────────────────────────────────────────────────────────

function guardHot() {
  try {
    const g = require('./cpuGuard');
    return !!(g && g.cpuGuard && g.cpuGuard.isHot());
  } catch { return false; }
}

/**
 * Should our background work run on a user's box instead of ours? True only
 * when the guard reports hot and some enabled node has instance cores to
 * spare. A signal, never an action — it starts nothing and stops nothing.
 */
function shouldOffload(opts = {}) {
  const p = opts.plan || plan({ db: opts.db });
  const hot = opts.hot != null ? !!opts.hot : guardHot();
  const nodes = p.users.filter((u) => u.enabled && u.instanceCores > 0);
  return {
    active: hot && nodes.length > 0,
    hot,
    nodes: nodes.length,
    powerReturnedCores: nodes.reduce((n, u) => n + u.powerReturnedCores, 0),
    reason: !hot ? 'box cool — no offload needed' : nodes.length ? 'box hot — offload available' : 'box hot — no enabled nodes',
  };
}

/** Least-used enabled node (most spare instance cores), or null. */
function chooseNode(kind = 'background', opts = {}) {
  const p = opts.plan || plan({ db: opts.db });
  const nodes = p.users.filter((u) => u.enabled && u.instanceCores > 0);
  if (!nodes.length) return null;
  return nodes.slice().sort((a, b) => b.instanceCores - a.instanceCores)[0];
}

/** Append one offload to the ledger. Never throws, never prints a secret. */
function recordOffload(entry = {}) {
  const row = {
    at: new Date().toISOString(),
    userId: entry.userId ? String(entry.userId) : null,
    node: entry.node || null,
    kind: entry.kind || 'background',
    cores: num(entry.cores) || 0,
    ramGb: num(entry.ramGb) || null,
    note: entry.note ? String(entry.note).slice(0, 200) : null,
  };
  try {
    fs.mkdirSync(path.dirname(LEDGER_FILE), { recursive: true });
    fs.appendFileSync(LEDGER_FILE, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch { /* the ledger is best-effort and never breaks the caller */ }
  return row;
}

/** Everything the owner route needs, in one object. */
function summary({ db } = {}) {
  const p = plan({ db });
  let guard = null;
  try {
    const g = require('./cpuGuard');
    if (g && g.cpuGuard) guard = g.cpuGuard.state();
  } catch { /* no guard — summary still answers */ }
  return {
    ...p,
    offload: shouldOffload({ plan: p }),
    cpuGuard: guard,
    powerReturnedCores: p.users.reduce((n, u) => n + u.powerReturnedCores, 0),
    ourAllowanceCores: p.users.reduce((n, u) => n + u.ourAllowanceCores, 0),
  };
}

module.exports = {
  POLICY_FILE,
  LEDGER_FILE,
  POLICY_DEFAULTS,
  loadPolicy,
  setUserPolicy,
  saveMeasured,
  readUserBoxes,
  allocate,
  plan,
  selfPlan,
  shouldOffload,
  chooseNode,
  recordOffload,
  summary,
};
