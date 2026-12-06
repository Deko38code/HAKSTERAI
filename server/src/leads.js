'use strict';
/**
 * Build-notes lead capture.
 *
 * Owner (2026-12-06): "add to admin" — the free build-notes email list lives in
 * the admin as a real panel instead of a separate Flask process.
 *
 * Storage is a dedicated SQLite file (`data/leads.db`, gitignored with `data/`)
 * written with the same better-sqlite3 the server already loads. It is kept out
 * of `hakster.db` on purpose: the live server holds an unlinked WAL on that file
 * and lead capture must never contend with it.
 *
 * Rules that hold here:
 *  - the email is normalised and validated before it is stored (§10);
 *  - a repeat signup is a no-op and still reads as success (never an error page
 *    for someone who already subscribed);
 *  - IP / user agent are recorded because the owner asked for the same capture
 *    the pasted app collected, but every field is length-capped and the IP is
 *    the first hop only;
 *  - nothing here prints, logs or returns a secret, and no admin token is read
 *    from anywhere — reads are gated by the server's own owner check.
 */

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.LEADS_DB || path.join(__dirname, '..', '..', 'data', 'leads.db');

let db = null;

function getDb() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const handle = new Database(DB_PATH);
  handle.pragma('journal_mode = WAL');
  handle.pragma('busy_timeout = 5000');
  handle.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      email       TEXT UNIQUE NOT NULL,
      source      TEXT,
      medium      TEXT,
      campaign    TEXT,
      referrer    TEXT,
      ip          TEXT,
      ua          TEXT,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_leads_created ON leads (created_at DESC);
  `);
  db = handle;
  return db;
}

function clip(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** Same shape the pasted app validated: one @, a dot in the domain, ≤254 chars. */
function normalizeEmail(raw) {
  const email = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!email || email.length > 254) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
  return email;
}

/** UTC timestamp at second precision, matching the pasted app's format. */
function stamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function addLead(input = {}) {
  const email = normalizeEmail(input.email);
  if (!email) return { ok: false, error: 'invalid-email' };
  try {
    const info = getDb().prepare(
      `INSERT OR IGNORE INTO leads (email, source, medium, campaign, referrer, ip, ua, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      email,
      clip(input.source, 120),
      clip(input.medium, 120),
      clip(input.campaign, 160),
      clip(input.referrer, 500),
      clip(input.ip, 64),
      clip(input.ua, 400),
      stamp()
    );
    return { ok: true, duplicate: info.changes === 0, email };
  } catch (err) {
    return { ok: false, error: 'store-failed' };
  }
}

function listLeads(opts = {}) {
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 200, 1), 1000);
  const offset = Math.max(parseInt(opts.offset, 10) || 0, 0);
  const q = clip(opts.q, 120);
  const d = getDb();
  // instr() instead of LIKE: a search for "100%" stays a literal search instead
  // of a wildcard, and no escaping rules are needed.
  const where = q
    ? `WHERE instr(lower(email), lower(@q)) > 0
         OR instr(lower(coalesce(source, '')), lower(@q)) > 0
         OR instr(lower(coalesce(campaign, '')), lower(@q)) > 0`
    : '';
  const params = q ? { q } : {};
  const rows = d.prepare(
    `SELECT id, email, source, medium, campaign, referrer, created_at
       FROM leads ${where}
      ORDER BY id DESC
      LIMIT @limit OFFSET @offset`
  ).all({ ...params, limit, offset });
  const total = d.prepare(`SELECT COUNT(*) AS n FROM leads ${where}`).get(params).n;
  return { rows, total, limit, offset };
}

function stats() {
  const d = getDb();
  const total = d.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
  const dayStart = new Date().toISOString().slice(0, 10) + 'T00:00:00Z';
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const today = d.prepare('SELECT COUNT(*) AS n FROM leads WHERE created_at >= ?').get(dayStart).n;
  const last7 = d.prepare('SELECT COUNT(*) AS n FROM leads WHERE created_at >= ?').get(weekAgo).n;
  const bySource = d.prepare(
    `SELECT COALESCE(NULLIF(source, ''), '(direct)') AS source, COUNT(*) AS n
       FROM leads GROUP BY 1 ORDER BY n DESC LIMIT 8`
  ).all();
  return { total, today, last7, bySource };
}

function csvCell(value) {
  const s = String(value == null ? '' : value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function leadsCsv() {
  const columns = ['id', 'email', 'source', 'medium', 'campaign', 'referrer', 'created_at'];
  const rows = getDb().prepare(
    `SELECT ${columns.join(', ')} FROM leads ORDER BY id ASC`
  ).all();
  const lines = [columns.join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(row[c])).join(','));
  return lines.join('\r\n') + '\r\n';
}

/** First hop only — an X-Forwarded-For chain is not an address. */
function clientIp(req) {
  const forwarded = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '');
  const first = forwarded.split(',')[0].trim();
  return (first || req.ip || (req.socket && req.socket.remoteAddress) || '').slice(0, 64);
}

const buckets = new Map();
const WINDOW_MS = 60000;
const LIMIT = 6; // six signups a minute from one address is generous for a person

function allowSubscribe(key) {
  const now = Date.now();
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now - v.start > WINDOW_MS) buckets.delete(k);
  }
  const rec = buckets.get(key);
  if (!rec || now - rec.start > WINDOW_MS) {
    buckets.set(key, { start: now, count: 1 });
    return true;
  }
  rec.count += 1;
  return rec.count <= LIMIT;
}

module.exports = {
  DB_PATH,
  getDb,
  normalizeEmail,
  addLead,
  listLeads,
  stats,
  leadsCsv,
  clientIp,
  allowSubscribe,
};
