'use strict';

/**
 * Per-user provider credentials — one working key per paid model lane per account.
 *
 * Owner (2026-11-29): "make sure each pro user we get gets there own working
 * codex and deepseek key in our dash for there auth magic link etc no keys
 * expose only active checkpoint upon cli installs always security gate".
 *
 * What this module is:
 *   1. TWO gateway keys per account — `hkcx_` for the Codex Pro lane and
 *      `hkds_` for the DeepSeek lane. A key authorizes exactly one thing: the
 *      OpenAI-compatible gateway at /api/provider/v1. It is NOT a site session
 *      and cannot authenticate an owner/admin route, so a leaked provider key
 *      does not open the dashboard.
 *   2. The plaintext is never stored in clear: each row keeps an HMAC lookup
 *      hash and an AES-256-GCM sealed copy. That lets the approved CLI device
 *      sign-in re-deliver the account's own key at install without writing it
 *      anywhere in plaintext.
 *   3. The dashboard reads masked values only. The one-time plaintext paths are
 *      the approved CLI install exchange, and an owner rotation (new key, shown
 *      once). Every issue/rotate/revoke/deliver is written to an audit table.
 *
 * Nothing here bills, changes a plan, a route or a provider definition.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SECRET_FILE = process.env.PROVIDER_KEY_SECRET_FILE || path.join(DATA_DIR, '.provider-key-secret');

const LANES = {
  codex: {
    id: 'codex',
    label: 'Codex Pro',
    prefix: 'hkcx_',
    provider: 'codex-fast',
    fallbackProvider: 'codex-cli',
    note: 'Responses-API form of the Codex Pro lane; falls through to codex-cli.',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    prefix: 'hkds_',
    provider: 'deepseek-key2',
    fallbackProvider: 'deepseek',
    note: 'The keyed DeepSeek lane; falls through to the relay lane.',
  },
};

function laneList() {
  return Object.values(LANES).map((l) => ({
    id: l.id,
    label: l.label,
    prefix: l.prefix,
    provider: l.provider,
    fallbackProvider: l.fallbackProvider,
    note: l.note,
    basePath: '/api/provider/v1',
  }));
}

function laneById(id) {
  return LANES[String(id || '').toLowerCase()] || null;
}

function laneFor(rawKey) {
  const s = String(rawKey || '');
  for (const l of Object.values(LANES)) {
    if (s.startsWith(l.prefix)) return l;
  }
  return null;
}

// ── crypto ────────────────────────────────────────────────────────────────
let _secret = null;
function secret() {
  if (_secret) return _secret;
  try {
    const raw = fs.readFileSync(SECRET_FILE);
    if (raw.length >= 32) { _secret = raw.subarray(0, 32); return _secret; }
  } catch { /* first run — create it below */ }
  const fresh = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(SECRET_FILE, fresh, { mode: 0o600 });
  } catch (err) {
    console.warn('[provider-keys] could not persist the encryption secret:', err.message);
  }
  _secret = fresh;
  return _secret;
}

function seal(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

function open(sealed) {
  const [ivB, tagB, ctB] = String(sealed).split('.');
  if (!ivB || !tagB || !ctB) throw new Error('sealed key is malformed');
  const decipher = crypto.createDecipheriv('aes-256-gcm', secret(), Buffer.from(ivB, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB, 'base64url')), decipher.final()]).toString('utf8');
}

function hashKey(raw, laneId) {
  return crypto.createHmac('sha256', secret()).update(`${laneId}:${raw}`).digest('hex');
}

function generate(lane) {
  // 24 random bytes = 48 hex chars, comfortably above any guessing budget.
  return lane.prefix + crypto.randomBytes(24).toString('hex');
}

function hintFor(key) {
  return `${key.slice(0, 12)}…${key.slice(-4)}`;
}

// ── schema ────────────────────────────────────────────────────────────────
function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS user_provider_keys (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL,
    lane          TEXT NOT NULL,
    key_hash      TEXT NOT NULL UNIQUE,
    key_hint      TEXT NOT NULL,
    sealed        TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'active',
    created_at    INTEGER NOT NULL,
    rotated_at    INTEGER,
    delivered_at  INTEGER,
    last_used_at  INTEGER,
    use_count     INTEGER NOT NULL DEFAULT 0,
    token_count   INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, lane)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_upk_user ON user_provider_keys(user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_upk_hash ON user_provider_keys(key_hash)');
  db.exec(`CREATE TABLE IF NOT EXISTS user_provider_key_audit (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    lane        TEXT NOT NULL,
    action      TEXT NOT NULL,
    performed_by TEXT,
    actor_ip    TEXT,
    note        TEXT,
    created_at  INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_upk_audit_user ON user_provider_key_audit(user_id, created_at DESC)');
}

function audit(db, { userId, lane, action, performedBy, actorIp, note }) {
  try {
    ensureTables(db);
    db.prepare(`INSERT INTO user_provider_key_audit (id, user_id, lane, action, performed_by, actor_ip, note, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('upka_' + crypto.randomBytes(10).toString('hex'), String(userId), String(lane || ''),
        String(action || '').slice(0, 40), String(performedBy || '').slice(0, 120),
        String(actorIp || '').slice(0, 80), String(note || '').slice(0, 240),
        Math.floor(Date.now() / 1000));
  } catch (err) {
    console.warn('[provider-keys] audit write failed:', err.message);
  }
}

// ── public row shape (never carries the key) ──────────────────────────────
function publicRow(row) {
  if (!row) return null;
  const lane = laneById(row.lane);
  return {
    lane: row.lane,
    label: lane ? lane.label : row.lane,
    hint: row.key_hint,
    status: row.status,
    provider: lane ? lane.provider : null,
    createdAt: row.created_at || null,
    rotatedAt: row.rotated_at || null,
    deliveredAt: row.delivered_at || null,
    lastUsedAt: row.last_used_at || null,
    useCount: row.use_count || 0,
    tokenCount: row.token_count || 0,
  };
}

function getRow(db, userId, laneId) {
  ensureTables(db);
  return db.prepare('SELECT * FROM user_provider_keys WHERE user_id = ? AND lane = ?').get(String(userId), String(laneId));
}

/**
 * Issue (or return) the account's key for one lane.
 * `rotate:true` mints a new key and immediately invalidates the old one.
 * Returns the plaintext once — the caller must not log or persist it.
 */
function issue(db, userId, laneId, opts = {}) {
  const lane = laneById(laneId);
  if (!lane) { const e = new Error('unknown lane'); e.code = 'BAD_LANE'; throw e; }
  if (!userId) { const e = new Error('user required'); e.code = 'NO_USER'; throw e; }
  ensureTables(db);
  const existing = getRow(db, userId, lane.id);
  if (existing && existing.status === 'active' && !opts.rotate) {
    let key = '';
    try { key = open(existing.sealed); } catch (err) {
      const e = new Error('the stored key cannot be opened — rotate it'); e.code = 'SEALED'; throw e;
    }
    return { row: existing, key, created: false, rotated: false };
  }
  const key = generate(lane);
  const now = Math.floor(Date.now() / 1000);
  const id = existing ? existing.id : 'upk_' + crypto.randomBytes(10).toString('hex');
  const sealed = seal(key);
  const hash = hashKey(key, lane.id);
  db.prepare(`INSERT INTO user_provider_keys
      (id, user_id, lane, key_hash, key_hint, sealed, status, created_at, rotated_at, delivered_at, last_used_at, use_count, token_count)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL, NULL, 0, 0)
      ON CONFLICT(user_id, lane) DO UPDATE SET
        key_hash = excluded.key_hash,
        key_hint = excluded.key_hint,
        sealed = excluded.sealed,
        status = 'active',
        rotated_at = excluded.rotated_at,
        delivered_at = NULL,
        last_used_at = NULL,
        use_count = 0,
        token_count = 0`)
    .run(id, String(userId), lane.id, hash, hintFor(key), sealed, existing ? existing.created_at : now, existing ? now : null);
  const row = getRow(db, userId, lane.id);
  audit(db, {
    userId, lane: lane.id, action: existing ? 'rotate' : 'issue',
    performedBy: opts.performedBy, actorIp: opts.actorIp,
    note: opts.reason || (existing ? 'rotated' : 'issued'),
  });
  return { row, key, created: !existing, rotated: !!existing };
}

/** Ensure a key exists for a lane without rotating an existing one. */
function ensureLane(db, userId, laneId, opts = {}) {
  return issue(db, userId, laneId, { ...opts, rotate: false });
}

function revoke(db, userId, laneId, opts = {}) {
  const lane = laneById(laneId);
  if (!lane) { const e = new Error('unknown lane'); e.code = 'BAD_LANE'; throw e; }
  ensureTables(db);
  const existing = getRow(db, userId, lane.id);
  if (!existing) return { revoked: false };
  // Overwrite the hash and the sealed copy: a revoked key can never be matched
  // or decrypted again, even with the server secret in hand.
  db.prepare(`UPDATE user_provider_keys
              SET status = 'revoked', key_hash = ?, sealed = '', rotated_at = ?
              WHERE user_id = ? AND lane = ?`)
    .run(hashKey(crypto.randomBytes(32).toString('hex'), lane.id), Math.floor(Date.now() / 1000), String(userId), lane.id);
  audit(db, {
    userId, lane: lane.id, action: 'revoke',
    performedBy: opts.performedBy, actorIp: opts.actorIp, note: opts.reason || 'revoked',
  });
  return { revoked: true };
}

/**
 * The CLI install checkpoint: make sure both lane keys exist, mark them
 * delivered, and hand the account its own plaintext. This is the only place a
 * key is returned outside an owner rotation.
 */
function deliverForUser(db, userId, opts = {}) {
  ensureTables(db);
  const out = { lanes: {}, deliveredAt: Math.floor(Date.now() / 1000) };
  for (const lane of Object.values(LANES)) {
    const res = ensureLane(db, userId, lane.id, { performedBy: opts.performedBy || 'cli-install' });
    let key = '';
    try { key = open(res.row.sealed); } catch { key = ''; }
    if (!key) continue;
    db.prepare('UPDATE user_provider_keys SET delivered_at = ? WHERE user_id = ? AND lane = ?')
      .run(out.deliveredAt, String(userId), lane.id);
    out.lanes[lane.id] = {
      key,
      hint: hintFor(key),
      provider: lane.provider,
      label: lane.label,
      baseUrl: '/api/provider/v1',
    };
    audit(db, {
      userId, lane: lane.id, action: 'deliver',
      performedBy: opts.performedBy || 'cli-install', actorIp: opts.actorIp,
      note: res.created ? 'issued at install' : 're-delivered at install',
    });
  }
  return out;
}

/** Resolve a presented key → { row, lane } for an active credential only. */
function resolve(db, rawKey) {
  const lane = laneFor(rawKey);
  if (!lane) return null;
  const s = String(rawKey);
  // Shape check before touching the DB keeps junk out of an indexed lookup.
  if (!new RegExp(`^${lane.prefix}[a-f0-9]{48}$`).test(s)) return null;
  ensureTables(db);
  const row = db.prepare("SELECT * FROM user_provider_keys WHERE key_hash = ? AND status = 'active'")
    .get(hashKey(s, lane.id));
  if (!row) return null;
  return { row, lane };
}

function recordUse(db, keyId, { tokens = 0 } = {}) {
  if (!keyId) return;
  try {
    ensureTables(db);
    db.prepare(`UPDATE user_provider_keys
                SET use_count = use_count + 1,
                    token_count = token_count + ?,
                    last_used_at = ?
                WHERE id = ?`).run(Math.max(0, Math.round(Number(tokens) || 0)), Math.floor(Date.now() / 1000), keyId);
  } catch (err) {
    console.warn('[provider-keys] usage write failed:', err.message);
  }
}

function getForUser(db, userId) {
  ensureTables(db);
  const rows = db.prepare('SELECT * FROM user_provider_keys WHERE user_id = ?').all(String(userId));
  const byLane = new Map(rows.map((r) => [r.lane, r]));
  return Object.values(LANES).map((l) => publicRow(byLane.get(l.id)) || {
    lane: l.id, label: l.label, hint: null, status: 'not_issued', provider: l.provider,
    createdAt: null, rotatedAt: null, deliveredAt: null, lastUsedAt: null, useCount: 0, tokenCount: 0,
  });
}

function listAll(db, limit = 300) {
  ensureTables(db);
  const rows = db.prepare(`SELECT u.id, u.username, u.email, u.plan, u.role, u.status, u.created_at,
      ck.key_hint AS codex_hint, ck.status AS codex_status, ck.last_used_at AS codex_last,
      ck.use_count AS codex_uses, ck.token_count AS codex_tokens, ck.delivered_at AS codex_delivered,
      dk.key_hint AS deepseek_hint, dk.status AS deepseek_status, dk.last_used_at AS deepseek_last,
      dk.use_count AS deepseek_uses, dk.token_count AS deepseek_tokens, dk.delivered_at AS deepseek_delivered
    FROM users u
    LEFT JOIN user_provider_keys ck ON ck.user_id = u.id AND ck.lane = 'codex'
    LEFT JOIN user_provider_keys dk ON dk.user_id = u.id AND dk.lane = 'deepseek'
    ORDER BY u.created_at DESC LIMIT ?`).all(Math.max(1, Math.min(2000, Number(limit) || 300)));
  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    email: r.email,
    plan: r.plan,
    role: r.role,
    accountStatus: r.status,
    createdAt: r.created_at || null,
    lanes: {
      codex: {
        hint: r.codex_hint || null,
        status: r.codex_status || 'not_issued',
        lastUsedAt: r.codex_last || null,
        useCount: r.codex_uses || 0,
        tokenCount: r.codex_tokens || 0,
        deliveredAt: r.codex_delivered || null,
      },
      deepseek: {
        hint: r.deepseek_hint || null,
        status: r.deepseek_status || 'not_issued',
        lastUsedAt: r.deepseek_last || null,
        useCount: r.deepseek_uses || 0,
        tokenCount: r.deepseek_tokens || 0,
        deliveredAt: r.deepseek_delivered || null,
      },
    },
  }));
}

/**
 * Real counters for the monitor. Nothing estimated: key totals come from the
 * key table, monthly calls/tokens from the same user_token_usage ledger the
 * rest of the admin dashboard reads.
 */
function stats(db, { sinceSec = 0, topLimit = 8 } = {}) {
  ensureTables(db);
  const perLane = db.prepare(`SELECT lane,
      COUNT(*) AS keys,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
      COALESCE(SUM(use_count), 0) AS uses,
      COALESCE(SUM(token_count), 0) AS tokens
    FROM user_provider_keys GROUP BY lane`).all();
  const laneMap = new Map(perLane.map((r) => [r.lane, r]));
  const lanes = Object.values(LANES).map((l) => {
    const r = laneMap.get(l.id) || {};
    return { lane: l.id, label: l.label, keys: r.keys || 0, active: r.active || 0, uses: r.uses || 0, tokens: r.tokens || 0 };
  });

  let topUsers = [];
  try {
    topUsers = db.prepare(`SELECT t.user_id, u.username, u.email, COUNT(*) AS calls,
        COALESCE(SUM(t.input_tokens + t.output_tokens), 0) AS tokens
      FROM user_token_usage t LEFT JOIN users u ON u.id = t.user_id
      WHERE t.created_at >= ?
      GROUP BY t.user_id ORDER BY calls DESC LIMIT ?`).all(Number(sinceSec) || 0, Math.max(1, Math.min(20, topLimit)))
      .map((r) => ({
        userId: r.user_id,
        label: r.username || r.email || String(r.user_id).slice(0, 8),
        calls: r.calls || 0,
        tokens: r.tokens || 0,
      }));
  } catch { topUsers = []; }

  const issued = lanes.reduce((n, l) => n + l.keys, 0);
  const active = lanes.reduce((n, l) => n + l.active, 0);
  return { lanes, issued, active, topUsers };
}

module.exports = {
  LANES,
  laneList,
  laneById,
  laneFor,
  ensureTables,
  getForUser,
  issue,
  ensureLane,
  revoke,
  deliverForUser,
  resolve,
  recordUse,
  listAll,
  stats,
  audit,
  publicRow,
};
