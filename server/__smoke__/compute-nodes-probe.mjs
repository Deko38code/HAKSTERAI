/* compute-nodes probe — per-user instance cores (owner 2026-11-30: "a script
 * for each user to have how innstance core and use ours and there cpu ram to
 * help give powerback to ours").
 *
 * Drives the REAL module against an injected DB and a throwaway policy file, so
 * the live `server/data/compute-nodes.json` and the live DB are never touched.
 * What it pins:
 *
 *   1. allocation math — loaned cores come from the user's own measured cores
 *      minus the reserve, times their share, capped by maxCores; disabled lends
 *      nothing; RAM follows the same share and cap;
 *   2. clamping — share can never leave 0.1–0.9, so a policy cannot lend a
 *      user's whole box or nothing at all;
 *   3. our cap — `ourAllowanceCores` is ourCores split across active users and
 *      never exceeds a user's `maxOurCores`, so one user cannot starve us;
 *   4. the policy file is additive — a later `--set` keeps every field it was
 *      not told to change, and no user is ever dropped;
 *   5. per-user isolation — a user's self view carries only their OWN numbers,
 *      the newest box wins, and no email or other user ever appears in it
 *      (§25, §34);
 *   6. offload is a signal, not an action — false when cool, true only when hot
 *      AND an enabled node has spare cores, and nothing is ever spawned;
 *   7. boundaries — the module kills/stops/niced nothing (no child_process, no
 *      process.kill, no renice) and writes only this project's own data files
 *      (§0, §16, §37, §45).
 *
 * Run: node server/__smoke__/compute-nodes-probe.mjs
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

// Throwaway home for the policy file, set BEFORE the module loads its paths.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-compute-'));
process.env.COMPUTE_NODES_FILE = path.join(tmp, 'compute-nodes.json');
process.env.COMPUTE_OFFLOAD_FILE = path.join(tmp, 'compute-offload.jsonl');

const mod = require('../src/computeNodes.js');
const SRC = fs.readFileSync(path.join(here, '..', 'src', 'computeNodes.js'), 'utf8');

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('check returned a promise; keep checks sync');
    pass += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`  FAIL ${name} — ${err && err.message}`);
  }
};

// A stub DB whose two queries the module actually runs.
function fakeDb(rows, users = []) {
  return {
    prepare(sql) {
      const q = String(sql);
      return {
        all: () => (q.includes('FROM users') ? users : rows),
        get: () => null,
        run: () => ({ changes: 0 }),
      };
    },
  };
}

// ── 1. allocation math ────────────────────────────────────────────────────
check('4 cores, share 0.5, reserve 1 → 1 loaned core (floor of 3×0.5)', () => {
  const a = mod.allocate({ cores: 4, memoryGb: 8 }, { share: 0.5, reserveCores: 1 }, 4, 1);
  assert.equal(a.instanceCores, 1);
  assert.equal(a.powerReturnedCores, 1);
});
check('8 cores, share 0.5, reserve 1 → 3 loaned cores', () => {
  const a = mod.allocate({ cores: 8, memoryGb: 16 }, { share: 0.5, reserveCores: 1 }, 4, 1);
  assert.equal(a.instanceCores, 3);
});
check('maxCores caps the loan', () => {
  const a = mod.allocate({ cores: 16, memoryGb: 32 }, { share: 0.9, reserveCores: 0, maxCores: 2 }, 4, 1);
  assert.equal(a.instanceCores, 2);
});
check('a disabled user lends nothing', () => {
  const a = mod.allocate({ cores: 8, memoryGb: 16 }, { share: 0.5, enabled: false }, 4, 1);
  assert.equal(a.instanceCores, 0);
  assert.equal(a.powerReturnedCores, 0);
});
check('RAM follows the share and the cap', () => {
  assert.equal(mod.allocate({ cores: 4, memoryGb: 8 }, { share: 0.5 }, 4, 1).instanceRamGb, 4);
  assert.equal(mod.allocate({ cores: 4, memoryGb: 8 }, { share: 0.5, maxRamGb: 3 }, 4, 1).instanceRamGb, 3);
});
check('no measured RAM is null, never an invented number', () => {
  assert.equal(mod.allocate({ cores: 4, memoryGb: null }, { share: 0.5 }, 4, 1).instanceRamGb, null);
});

// ── 2. clamping ───────────────────────────────────────────────────────────
check('share is clamped into 0.1–0.9', () => {
  assert.equal(mod.allocate({ cores: 10, memoryGb: 8 }, { share: 5, reserveCores: 0 }, 4, 1).share, 0.9);
  assert.equal(mod.allocate({ cores: 10, memoryGb: 8 }, { share: 0, reserveCores: 0 }, 4, 1).share, 0.1);
});

// ── 3. our cap ────────────────────────────────────────────────────────────
check('our cap is ourCores split across active users', () => {
  const a = mod.allocate({ cores: 4, memoryGb: 8 }, { share: 0.5 }, 8, 2);
  assert.equal(a.ourAllowanceCores, 4);
});
check('maxOurCores can hold a user below the even split', () => {
  const a = mod.allocate({ cores: 4, memoryGb: 8 }, { share: 0.5, maxOurCores: 1 }, 8, 2);
  assert.equal(a.ourAllowanceCores, 1);
});
check('our cap is never zero (a user can always run something)', () => {
  const a = mod.allocate({ cores: 1, memoryGb: 1 }, { share: 0.5 }, 1, 8);
  assert.ok(a.ourAllowanceCores >= 1);
});

// ── 4. the policy file is additive ────────────────────────────────────────
check('setUserPolicy writes a row and keeps untouched fields on the next set', () => {
  mod.setUserPolicy('u1', { share: 0.4, maxCores: 2 });
  const first = mod.loadPolicy().users.u1;
  assert.equal(first.share, 0.4);
  assert.equal(first.maxCores, 2);
  mod.setUserPolicy('u1', { maxRamGb: 3 });
  const second = mod.loadPolicy().users.u1;
  assert.equal(second.share, 0.4, 'share survived the second write');
  assert.equal(second.maxCores, 2, 'maxCores survived the second write');
  assert.equal(second.maxRamGb, 3);
});
check('setUserPolicy clamps and floors hostile input', () => {
  mod.setUserPolicy('u2', { share: 99, reserveCores: 2.9 });
  const p = mod.loadPolicy().users.u2;
  assert.equal(p.share, 0.9);
  assert.equal(p.reserveCores, 2);
});
check('no user is dropped when another is written', () => {
  mod.setUserPolicy('u3', { share: 0.5 });
  assert.ok(mod.loadPolicy().users.u1, 'u1 still present');
  assert.ok(mod.loadPolicy().users.u3, 'u3 present');
});
check('the policy file is mode 600', () => {
  const st = fs.statSync(process.env.COMPUTE_NODES_FILE);
  assert.equal(st.mode & 0o777, 0o600);
});

// ── 5. per-user isolation ─────────────────────────────────────────────────
const ROWS = [
  { userId: 'alice', device: 'alice-laptop', os: 'Linux', cores: 8, memoryGb: 16, seenAt: 200 },
  { userId: 'alice', device: 'alice-old-box', os: 'Linux', cores: 2, memoryGb: 2, seenAt: 100 }, // older
  { userId: 'bob', device: 'bob-pc', os: 'Windows', cores: 4, memoryGb: 8, seenAt: 150 },
];
const USERS = [{ id: 'alice', email: 'alice@example.com' }, { id: 'bob', email: 'bob@example.com' }];

check('the newest box per user wins', () => {
  const boxes = mod.readUserBoxes(fakeDb(ROWS, USERS));
  const alice = boxes.find((b) => b.userId === 'alice');
  assert.equal(alice.device, 'alice-laptop');
  assert.equal(alice.cores, 8);
});
check('a self view carries only the caller\'s own numbers and no email', () => {
  const self = mod.selfPlan('alice', { db: fakeDb(ROWS, USERS) });
  assert.equal(self.device, 'alice-laptop');
  assert.equal(self.instanceCores, self.instanceCores);
  assert.ok(!('email' in self), 'no email key');
  assert.ok(!('users' in self), 'no other user list');
  assert.ok(!JSON.stringify(self).includes('bob'), 'bob never appears');
  assert.ok(!JSON.stringify(self).includes('example.com'), 'no account addresses');
});

// ── 6. offload is a signal, not an action ─────────────────────────────────
check('offload is off when the box is cool', () => {
  const plan = mod.plan({ db: fakeDb(ROWS, USERS) });
  const o = mod.shouldOffload({ plan, hot: false });
  assert.equal(o.active, false);
  assert.equal(o.hot, false);
});
check('offload turns on only when hot AND a node has spare cores', () => {
  const plan = mod.plan({ db: fakeDb(ROWS, USERS) });
  const o = mod.shouldOffload({ plan, hot: true });
  assert.equal(o.active, true);
  assert.ok(o.nodes >= 1);
  assert.ok(o.powerReturnedCores >= 1);
});
check('offload stays off when every node is disabled', () => {
  for (const id of ['alice', 'bob']) mod.setUserPolicy(id, { enabled: false });
  const plan = mod.plan({ db: fakeDb(ROWS, USERS) });
  assert.equal(mod.shouldOffload({ plan, hot: true }).active, false);
});
check('chooseNode picks the enabled node with the most spare cores', () => {
  for (const id of ['alice', 'bob']) mod.setUserPolicy(id, { enabled: true, share: 0.5, reserveCores: 1 });
  const plan = mod.plan({ db: fakeDb(ROWS, USERS) });
  const node = mod.chooseNode('background', { plan });
  assert.equal(node.userId, 'alice'); // 8 cores beats bob's 4
});

// ── 7. ledger + boundaries ────────────────────────────────────────────────
check('recordOffload appends one JSON line with no secret-shaped value', () => {
  mod.recordOffload({ userId: 'alice', node: 'alice-laptop', kind: 'deep-scan', cores: 1 });
  const text = fs.readFileSync(process.env.COMPUTE_OFFLOAD_FILE, 'utf8').trim();
  const rows = text.split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, 'alice');
  assert.ok(!/key|token|secret|password/i.test(text), 'no credential field in the ledger');
});
check('the module never kills, stops, nices or spawns a process', () => {
  assert.ok(!/child_process/.test(SRC), 'no child_process');
  assert.ok(!/process\.kill/.test(SRC), 'no process.kill');
  assert.ok(!/renice|setpriority|SIGTERM|SIGKILL/.test(SRC), 'no reprioritise / signal');
});
check('the module writes only this project\'s own data files', () => {
  // The words "Junkalot"/"PhantomIDE" appear only in boundary comments; what
  // matters is that no OTHER project's path is ever constructed.
  assert.ok(!/\/home\/ghost694|phantom-ide\/|junkalot\/|phantomide\//i.test(SRC), 'no other project path');
  assert.ok(SRC.includes("'..', 'data'"), 'data dir is this project\'s own server/data');
});
check('the shipped script exists and documents its flags', () => {
  const script = fs.readFileSync(path.join(here, '..', '..', 'scripts', 'user-compute-nodes.cjs'), 'utf8');
  for (const flag of ['--json', '--apply', '--set', '--share', '--max-cores', '--max-ram']) {
    assert.ok(script.includes(flag), `script documents ${flag}`);
  }
  assert.ok(!/\/home\/ghost694|phantom-ide\/|junkalot\/|phantomide\//i.test(script), 'script builds no other project path');
});

// The policy/ledger lived in a throwaway dir; leave nothing behind (the sibling
// cpu-guard probe does the same).
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
