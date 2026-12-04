'use strict';

/**
 * Client desk — Junkalot's real bookings and real traffic, read for our owner admin.
 *
 * Owner (2026-12-05): "make sure we keep track of clients booking in our admin aswell
 * phantomide for traffic etc profits". This project only ever READS Junkalot: it copies
 * nothing into that project and writes nothing into it (§16, §36, §52). The numbers are
 * counted by sqlite3 on Parrot against the live databases opened read-only, so a booking
 * that is on her books but not yet visible through a page cache still counts here.
 *
 * A read that fails is reported as failed. No figure is estimated, defaulted or carried
 * over from the last success — a stale booking count is worse than none (§10, §13, §50.1).
 */

const { execFile } = require('child_process');

const SSH_ALIAS = process.env.PEER_SSH_ALIAS || 'parrot';
const CACHE_MS = 120000;

// One remote script, shipped base64 so no quoting survives the SSH hop. Every query is
// -readonly; json_object builds the payload inside sqlite3 so no parsing happens there.
const REMOTE_SCRIPT = `
DB=/home/ghost694/junkalot/data/bookings.db
SEC=/home/ghost694/junkalot/data/security.db
B=$(sqlite3 -readonly "$DB" "SELECT json_object('total',COUNT(*),'pending',COUNT(CASE WHEN status='pending' THEN 1 END),'today',COUNT(CASE WHEN date(created_at)=date('now') THEN 1 END),'last7d',COUNT(CASE WHEN created_at>=datetime('now','-6 days','start of day') THEN 1 END),'completed',COUNT(CASE WHEN status='completed' THEN 1 END),'cancelled',COUNT(CASE WHEN status='cancelled' THEN 1 END),'oldestPendingAt',MIN(CASE WHEN status='pending' THEN created_at END)) FROM bookings" 2>/dev/null)
N=$(sqlite3 -readonly "$DB" "SELECT json_object('invoice_number',invoice_number,'name',name,'service',service,'created_at',created_at,'status',status) FROM bookings ORDER BY id DESC LIMIT 1" 2>/dev/null)
T=$(sqlite3 -readonly "$SEC" "SELECT json_object('views',COUNT(*),'today',COUNT(CASE WHEN date(created_at)=date('now') THEN 1 END),'last7d',COUNT(CASE WHEN created_at>=datetime('now','-6 days','start of day') THEN 1 END),'visitorsToday',COUNT(DISTINCT CASE WHEN date(created_at)=date('now') THEN ip END),'visitors7d',COUNT(DISTINCT CASE WHEN created_at>=datetime('now','-6 days','start of day') THEN ip END)) FROM visitor_events" 2>/dev/null)
[ -z "$B" ] && B=null
[ -z "$N" ] && N=null
[ -z "$T" ] && T=null
printf '{"bookings":%s,"newest":%s,"traffic":%s}\\n' "$B" "$N" "$T"
`;

const REMOTE_B64 = Buffer.from(REMOTE_SCRIPT, 'utf8').toString('base64');
const REMOTE_CMD = 'echo ' + REMOTE_B64 + ' | base64 -d | bash';

let cache = { at: 0, value: null };

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function normalise(raw) {
  const bookings = raw && raw.bookings && typeof raw.bookings === 'object' ? raw.bookings : null;
  if (!bookings || !Number.isFinite(Number(bookings.total))) {
    return { ok: false, reason: 'unreadable' };
  }
  const traffic = raw.traffic && typeof raw.traffic === 'object' ? raw.traffic : null;
  const newest = raw.newest && typeof raw.newest === 'object' ? raw.newest : null;
  return {
    ok: true,
    bookings: {
      total: num(bookings.total),
      pending: num(bookings.pending),
      today: num(bookings.today),
      last7d: num(bookings.last7d),
      completed: num(bookings.completed),
      cancelled: num(bookings.cancelled),
      oldestPendingAt: bookings.oldestPendingAt || null,
    },
    newest: newest
      ? {
          invoice_number: newest.invoice_number || null,
          name: newest.name || null,
          service: newest.service || null,
          created_at: newest.created_at || null,
          status: newest.status || null,
        }
      : null,
    traffic: traffic
      ? {
          views: num(traffic.views),
          today: num(traffic.today),
          last7d: num(traffic.last7d),
          visitorsToday: num(traffic.visitorsToday),
          visitors7d: num(traffic.visitors7d),
        }
      : null,
  };
}

function fetchDesk() {
  return new Promise((resolve) => {
    execFile(
      'ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-o', 'StrictHostKeyChecking=accept-new',
        SSH_ALIAS,
        REMOTE_CMD,
      ],
      { timeout: 12000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, reason: 'unreachable' });
          return;
        }
        let raw;
        try {
          raw = JSON.parse(String(stdout || '').trim());
        } catch {
          resolve({ ok: false, reason: 'unreadable' });
          return;
        }
        resolve(normalise(raw));
      }
    );
  });
}

/**
 * Read the client desk. Cached for two minutes; a failure is cached too (briefly) so a
 * dead SSH path cannot be retried on every admin refresh — but a failure never replaces
 * a figure with a zero.
 */
async function read() {
  const now = Date.now();
  if (cache.value && now - cache.at < CACHE_MS) return cache.value;
  const value = await fetchDesk();
  const out = Object.assign(
    {
      source: 'junkalot.co · read only over ssh',
      generatedAt: new Date().toISOString(),
    },
    value
  );
  cache = { at: now, value: out };
  return out;
}

function _resetCache() {
  cache = { at: 0, value: null };
}

module.exports = { read, _resetCache, _normalise: normalise, CACHE_MS };
