/* user-ports.js — fresh, per-account ports for a user's own projects.
 *
 * Owner, 2026-12-20: "we need to make sure are cli when new users install it
 * that the services ports are all fresh for users projects and must know cli by
 * users email profile etc check dont break".
 *
 * The quick-start list (ui/src/ports-quickstart.mjs) is OUR box: 3579, 8081,
 * 5555, 8888 … those are the owner's services. On a new install none of them
 * exist, and handing those numbers out to a user's own project would both squat
 * a conventional dev port and collide the moment anything conventional starts.
 *
 * So a user's projects get their own block, out of a band no OS uses for
 * outbound ports:
 *
 *   • 20000–29999 sits below Linux's default ephemeral range (32768–60999) and
 *     far below Windows/macOS dynamic ports (49152+), so the kernel will never
 *     hand one of these out from under a user's service.
 *   • It is above the conventional dev band (3000–9999, 11434, …) so nothing
 *     "obvious" is taken from the machine's own tooling.
 *   • The owner's reserved map is refused even if it ever overlapped.
 *
 * The block is derived from the account (so the same user gets the same ports
 * on every run) and then MEASURED against the live listener list before it is
 * claimed (§13: never call a port free without a scan). If a recorded port is
 * now occupied by something else, only that one moves; the rest of the block is
 * kept, so a user's project config does not churn.
 *
 * Nothing here starts, stops or binds a service. It answers ports.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { haksterDir } = require('./home-dir');

/* A band no OS hands out for outbound connections. Linux default ephemeral is
 * 32768–60999; Windows and macOS start dynamic ports at 49152. 20000–29999 is
 * clear of both and clear of the conventional dev range. */
const BAND_START = 20000;
const BAND_END = 29999;

/* Ports we must never allocate to a user project, even inside the band's guard:
 * the owner's services and the conventional ports every tool assumes are free. */
const RESERVED_PORTS = Object.freeze([
  22, 53, 80, 443, 3000, 3001, 3002, 3306, 3579, 3580, 4000, 4199, 5000, 5006,
  5432, 5555, 5556, 6379, 8000, 8008, 8080, 8081, 8082, 8090, 8100, 8111, 8112,
  8443, 8888, 9000, 9090, 9999, 11434,
]);

const DEFAULT_SLOTS = 6;
const SLOT_NAMES = Object.freeze(['app', 'web', 'api', 'admin', 'worker', 'preview']);

const STORE_VERSION = 1;

function storePath() {
  return path.join(haksterDir(), 'ports.json');
}

const asSet = (v) => (v instanceof Set ? v : new Set((Array.isArray(v) ? v : []).map(Number).filter(Boolean)));

/**
 * The durable key for an account. Prefer the server's user id (it survives an
 * email change), then the email, then the username, and only then the machine.
 * A key is never a secret and never leaves this file.
 */
function identityKey(user) {
  const u = user || {};
  const id = String(u.id || u.userId || '').trim();
  if (id) return `account:${id}`;
  const email = String(u.email || '').trim().toLowerCase();
  if (email) return `email:${email}`;
  const username = String(u.username || u.slug || '').trim().toLowerCase();
  if (username) return `user:${username}`;
  return `host:${String(os.hostname() || 'local').trim().toLowerCase() || 'local'}`;
}

/** The account as the CLI should show it back — the email is the identity the
 *  owner asked for, the username the short handle. Never a key (§9). */
function describeProfile(user) {
  const u = user || {};
  return {
    id: u.id ? String(u.id) : null,
    username: u.username ? String(u.username) : null,
    email: u.email ? String(u.email) : null,
    plan: u.plan ? String(u.plan) : null,
    role: u.role ? String(u.role) : null,
    isOwner: !!u.is_owner,
  };
}

/** A label for on-disk records: the handle, never the full address. */
function labelFor(user) {
  const u = user || {};
  return String(u.username || '').trim() || 'account';
}

/** Deterministic first candidate for this account, inside the band. */
function baseFor(key, slots = DEFAULT_SLOTS, start = BAND_START, end = BAND_END) {
  const width = Math.max(1, end - start + 1);
  const room = Math.max(1, width - Math.max(1, slots) - 1);
  const digest = crypto.createHash('sha256').update(`hakster-user-ports:${key}`).digest();
  return start + (digest.readUInt32BE(0) % room);
}

/**
 * Find `slots` consecutive free ports, starting at the account's deterministic
 * base and sliding forward with wraparound. Deterministic given the same busy
 * set, so a user re-running `hakster ports` never sees the block wander.
 * Returns { base, ports: [numbers] } or null when the band has no run.
 */
function allocate({ key, slots = DEFAULT_SLOTS, busy, reserved = RESERVED_PORTS, start = BAND_START, end = BAND_END }) {
  const used = asSet(busy);
  const blocked = asSet(reserved);
  const want = Math.max(1, Number(slots) || 1);
  const width = end - start + 1;
  if (want > width) return null;
  const free = (p) => p >= start && p <= end && !used.has(p) && !blocked.has(p);
  const origin = baseFor(key, want, start, end);
  for (let i = 0; i < width; i += 1) {
    const candidate = start + ((origin - start + i) % width);
    let ok = true;
    for (let k = 0; k < want; k += 1) {
      // wraparound inside the band, so a run can cross the top edge
      const p = start + ((candidate - start + k) % width);
      if (!free(p)) { ok = false; break; }
    }
    if (ok) {
      return {
        base: candidate,
        ports: Array.from({ length: want }, (_, k) => start + ((candidate - start + k) % width)),
      };
    }
  }
  return null;
}

function readStore(file = storePath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.accounts || typeof raw.accounts !== 'object') {
      return { version: STORE_VERSION, accounts: {} };
    }
    return { version: raw.version || STORE_VERSION, accounts: raw.accounts };
  } catch {
    return { version: STORE_VERSION, accounts: {} };
  }
}

function writeStore(store, file = storePath()) {
  const dir = path.dirname(file);
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reserve this account's project ports, keeping what is still free.
 *
 * `busy` is the live listener list from `scanPorts()` — the caller supplies it,
 * so this module never guesses and never binds. A recorded port that something
 * else now holds is replaced; every other recorded port is kept, so a user's
 * project config does not churn on a re-run.
 *
 * Returns:
 *   { key, label, profile, base, band, slots, ports: [{ name, port, free }],
 *     reused, moved: [{ name, from, to }], saved, at }
 */
function ensureUserPorts(opts = {}) {
  const user = opts.profile || opts.user || {};
  const key = opts.key || identityKey(user);
  const names = (Array.isArray(opts.names) && opts.names.length ? opts.names : SLOT_NAMES)
    .map((n) => String(n));
  const slots = names.length;
  const busy = asSet(opts.busy);
  const reserved = opts.reserved || RESERVED_PORTS;
  const file = opts.file || storePath();
  const persist = opts.persist !== false;

  const store = readStore(file);
  const prior = store.accounts[key] && typeof store.accounts[key] === 'object' ? store.accounts[key] : null;
  const priorPorts = Array.isArray(prior && prior.ports) ? prior.ports : [];
  const priorByName = new Map(priorPorts.map((p) => [String(p.name), Number(p.port)]));

  const blocked = asSet(reserved);
  const kept = [];
  const moved = [];
  const used = new Set(busy);
  let reused = 0;

  for (const name of names) {
    const want = priorByName.get(name);
    const ok = Number.isInteger(want) && want >= BAND_START && want <= BAND_END
      && !busy.has(want) && !blocked.has(want) && !used.has(want);
    if (ok) {
      used.add(want);
      kept.push({ name, port: want, free: true });
      reused += 1;
    } else {
      kept.push({ name, port: null, free: false });
      if (Number.isInteger(want)) moved.push({ name, from: want, to: null });
    }
  }

  // Allocate only the holes, in one contiguous run where possible.
  const holes = kept.filter((p) => p.port === null).map((p) => p.name);
  if (holes.length) {
    const run = allocate({ key, slots: holes.length, busy: [...used], reserved, start: opts.start, end: opts.end });
    if (!run) {
      // No run of holes size: fall back to one port at a time inside the band.
      for (const name of holes) {
        const one = allocate({ key: `${key}:${name}`, slots: 1, busy: [...used], reserved, start: opts.start, end: opts.end });
        if (!one) return { key, error: 'no free port in the 20000–29999 band', band: [BAND_START, BAND_END] };
        used.add(one.base);
        const row = kept.find((p) => p.name === name);
        row.port = one.base;
        row.free = true;
        const m = moved.find((x) => x.name === name);
        if (m) m.to = one.base;
      }
    } else {
      holes.forEach((name, i) => {
        const row = kept.find((p) => p.name === name);
        row.port = run.ports[i];
        row.free = true;
        const m = moved.find((x) => x.name === name);
        if (m) m.to = run.ports[i];
      });
    }
  }

  const ports = kept.map((p) => ({ name: p.name, port: p.port }));
  const base = ports.length ? Math.min(...ports.map((p) => Number(p.port))) : null;
  const at = new Date().toISOString();
  const changed = !prior
    || priorPorts.length !== ports.length
    || priorPorts.some((p, i) => String(p.name) !== ports[i].name || Number(p.port) !== ports[i].port);

  let saved = false;
  if (persist && changed) {
    const cleanMoved = moved.map((m) => ({ name: m.name, from: m.from, to: m.to }));
    store.version = STORE_VERSION;
    store.accounts[key] = {
      label: labelFor(user),
      base,
      ports,
      moved: cleanMoved,
      at,
    };
    saved = writeStore(store, file);
  }

  return {
    key,
    label: labelFor(user),
    profile: describeProfile(user),
    base,
    band: [BAND_START, BAND_END],
    slots,
    ports: kept,
    reused,
    moved: moved.map((m) => ({ name: m.name, from: m.from, to: m.to })),
    saved,
    at,
  };
}

/** Read back what this account already holds, without allocating anything. */
function peekUserPorts(opts = {}) {
  const user = opts.profile || opts.user || {};
  const key = opts.key || identityKey(user);
  const store = readStore(opts.file || storePath());
  const rec = store.accounts[key];
  if (!rec || !Array.isArray(rec.ports)) return null;
  return {
    key,
    label: rec.label || labelFor(user),
    base: rec.base || (rec.ports.length ? Math.min(...rec.ports.map((p) => Number(p.port))) : null),
    band: [BAND_START, BAND_END],
    ports: rec.ports.map((p) => ({ name: String(p.name), port: Number(p.port) })),
    at: rec.at || null,
  };
}

module.exports = {
  BAND_START,
  BAND_END,
  RESERVED_PORTS,
  DEFAULT_SLOTS,
  SLOT_NAMES,
  storePath,
  identityKey,
  describeProfile,
  baseFor,
  allocate,
  ensureUserPorts,
  peekUserPorts,
  readStore,
  writeStore,
};
