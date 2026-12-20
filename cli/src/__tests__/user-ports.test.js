'use strict';
/* user-ports.test.js — a new user's project ports are fresh, per account, and
 * measured, never guessed.
 *
 * Owner, 2026-12-20: "we need to make sure are cli when new users install it
 * that the services ports are all fresh for users projects and must know cli by
 * users email profile etc check dont break".
 *
 * What is pinned here:
 *   1. identity is the ACCOUNT — server id, else email, else handle, else host —
 *      so two installs signed in with different emails never share a block;
 *   2. every allocated port lands inside 20000–29999, a band no OS hands out for
 *      outbound connections, and never on a reserved/owner port;
 *   3. the same account gets the same block on every run (deterministic base),
 *      and a re-run with the same listener list moves nothing;
 *   4. only a port something ELSE now holds is moved — the rest are kept, so a
 *      user's project config does not churn;
 *   5. the store round-trips at mode 600 and never throws on a broken file.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const up = require('../user-ports.js');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakster-ports-'));
  return path.join(dir, 'ports.json');
}

const ALICE = { id: 42, username: 'alice', email: 'alice@example.com', plan: 'pro' };
const BOB = { id: 77, username: 'bob', email: 'bob@example.com' };

test('the band is below the OS ephemeral range and above the dev range', () => {
  assert.strictEqual(up.BAND_START, 20000);
  assert.strictEqual(up.BAND_END, 29999);
  assert.ok(up.BAND_END < 32768, 'must stay below Linux default ephemeral start');
  assert.ok(up.BAND_START > 11434, 'must stay clear of the conventional dev ports');
});

test('identity prefers the account id, then the email, then the handle', () => {
  assert.strictEqual(up.identityKey({ id: 42, email: 'a@b.c', username: 'a' }), 'account:42');
  assert.strictEqual(up.identityKey({ email: 'A@B.C', username: 'a' }), 'email:a@b.c');
  assert.strictEqual(up.identityKey({ username: 'Al' }), 'user:al');
  assert.match(up.identityKey({}), /^host:/);
  // two accounts are two keys, never one shared block
  assert.notStrictEqual(up.identityKey(ALICE), up.identityKey(BOB));
});

test('the profile is reported back with the email the owner asked for', () => {
  const p = up.describeProfile(ALICE);
  assert.strictEqual(p.email, 'alice@example.com');
  assert.strictEqual(p.username, 'alice');
  assert.strictEqual(p.id, '42');
  // nothing key-shaped and nothing secret is in a profile
  assert.strictEqual(Object.keys(p).some((k) => /key|token|secret|password/i.test(k)), false);
});

test('the block is deterministic per account', () => {
  const a = up.allocate({ key: 'email:alice@example.com', busy: [] });
  const b = up.allocate({ key: 'email:alice@example.com', busy: [] });
  assert.deepStrictEqual(a.ports, b.ports);
  const other = up.allocate({ key: 'email:bob@example.com', busy: [] });
  assert.notDeepStrictEqual(a.ports, other.ports);
});

test('every port is inside the band, free, and never reserved', () => {
  const busy = new Set([20000, 20001, 25000]);
  const alloc = up.allocate({ key: 'account:42', busy, reserved: up.RESERVED_PORTS });
  assert.ok(alloc, 'a block must be found');
  assert.strictEqual(alloc.ports.length, up.DEFAULT_SLOTS);
  assert.strictEqual(new Set(alloc.ports).size, alloc.ports.length);
  for (const p of alloc.ports) {
    assert.ok(p >= up.BAND_START && p <= up.BAND_END, `${p} is inside the band`);
    assert.ok(!busy.has(p), `${p} is not already listening`);
    assert.ok(!up.RESERVED_PORTS.includes(p), `${p} is not a reserved/owner port`);
  }
});

test('a full band is refused, not guessed around', () => {
  const full = [];
  for (let p = up.BAND_START; p <= up.BAND_START + 8; p += 1) full.push(p);
  const alloc = up.allocate({ key: 'account:42', busy: full, slots: 4, start: up.BAND_START, end: up.BAND_START + 8 });
  assert.strictEqual(alloc, null);
});

test('a first run persists a block and a re-run moves nothing', () => {
  const file = tmpFile();
  const first = up.ensureUserPorts({ profile: ALICE, busy: [], file });
  assert.ok(!first.error);
  assert.strictEqual(first.saved, true);
  assert.strictEqual(first.reused, 0);
  assert.strictEqual(first.ports.length, up.DEFAULT_SLOTS);
  assert.ok(fs.existsSync(file));

  const second = up.ensureUserPorts({ profile: ALICE, busy: [], file });
  assert.deepStrictEqual(second.ports, first.ports);
  assert.strictEqual(second.reused, up.DEFAULT_SLOTS);
  assert.deepStrictEqual(second.moved, []);
  assert.strictEqual(second.saved, false, 'an unchanged block is not rewritten');
});

test('only a port something else now holds is moved; the rest are kept', () => {
  const file = tmpFile();
  const first = up.ensureUserPorts({ profile: ALICE, busy: [], file });
  const taken = first.ports[2].port;
  const next = up.ensureUserPorts({ profile: ALICE, busy: [taken], file });

  const keptPorts = next.ports.filter((p) => p.name !== first.ports[2].name);
  keptPorts.forEach((p, i) => {
    const before = first.ports.filter((x) => x.name !== first.ports[2].name)[i];
    assert.strictEqual(p.port, before.port, `${p.name} keeps its port`);
  });
  const movedRow = next.ports.find((p) => p.name === first.ports[2].name);
  assert.notStrictEqual(movedRow.port, taken, 'the occupied port is replaced');
  assert.ok(movedRow.port >= up.BAND_START && movedRow.port <= up.BAND_END);
  assert.deepStrictEqual(next.moved.map((m) => m.name), [first.ports[2].name]);
  assert.strictEqual(next.moved[0].from, taken);
  assert.strictEqual(next.moved[0].to, movedRow.port);
});

test('two accounts on one machine hold two separate blocks', () => {
  const file = tmpFile();
  const alice = up.ensureUserPorts({ profile: ALICE, busy: [], file });
  const bob = up.ensureUserPorts({ profile: BOB, busy: alice.ports.map((p) => p.port), file });
  const overlap = bob.ports.filter((p) => alice.ports.some((a) => a.port === p.port));
  assert.deepStrictEqual(overlap, []);
  const bobPlain = bob.ports.map((p) => ({ name: p.name, port: p.port }));
  assert.deepStrictEqual(up.peekUserPorts({ profile: BOB, file }).ports, bobPlain);
});

test('the store is mode 600 and a broken file never throws', () => {
  const file = tmpFile();
  up.ensureUserPorts({ profile: ALICE, busy: [], file });
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  }
  fs.writeFileSync(file, '{not json');
  const alloc = up.ensureUserPorts({ profile: ALICE, busy: [], file });
  assert.ok(!alloc.error, 'a corrupt store falls back to a fresh allocation');
  assert.deepStrictEqual(up.peekUserPorts({ profile: BOB, file: path.join(path.dirname(file), 'nope.json') }), null);
});

test('nothing secret or account-identifying is written at rest', () => {
  const file = tmpFile();
  up.ensureUserPorts({ profile: ALICE, busy: [], file });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('alice@example.com'), 'the email is not written to disk');
  assert.ok(raw.includes('alice'), 'the handle labels the record');
  assert.strictEqual(/"key"|apiKey|token|secret/i.test(raw), false);
});
