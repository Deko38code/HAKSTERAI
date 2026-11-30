#!/usr/bin/env node
'use strict';
/**
 * user-compute-nodes — per-user instance cores: how much of each user's own
 * machine is lent to our work, and how much of our box that user may occupy.
 *
 * Owner, 2026-11-30: "have codex make a script for each user to have how
 * innstance core and use ours and there cpu ram to help give powerback to
 * ours".
 *
 * What "power back" means here, in measured terms:
 *   • Each CLI box already reports its own CPU cores and RAM when it registers
 *     (client_contexts → sessions → user). That is the only capacity input.
 *   • `INST CORES` / `INST RAM` is the slice of that user's box we may use —
 *     their contribution, the power given back to us.
 *   • `OUR CAP` is the ceiling on cores of OUR box that user's work may take,
 *     so one user can never starve the primary. It is computed as
 *     `ourCores / activeUsers`, bounded by the user's policy.
 *   • The server's CPU guard holds our own heavy background cycles while the
 *     box is hot (logs/cpu-guard.log, /api/cpu-guard/health), and
 *     `computeNodes.shouldOffload()` turns hot + spare node cores into an
 *     offload signal for background work.
 *
 * Usage
 *   node scripts/user-compute-nodes.cjs                 # table (read-only)
 *   node scripts/user-compute-nodes.cjs --json          # machine-readable
 *   node scripts/user-compute-nodes.cjs --apply         # save measured snapshot
 *   node scripts/user-compute-nodes.cjs --set <user> --share 0.4 --max-cores 2
 *   node scripts/user-compute-nodes.cjs --set <user> --max-ram 3 --reserve 1
 *   node scripts/user-compute-nodes.cjs --set <user> --max-our-cores 1
 *   node scripts/user-compute-nodes.cjs --set <user> --disable   (or --enable)
 *
 * <user> may be a user id or an account email. A policy is additive: a field
 * you do not pass is left exactly as it was, and no user is ever removed.
 *
 * Boundaries: reads the shared DB read-only, writes only
 * server/data/compute-nodes.json (mode 600) and never writes into Junkalot,
 * PhantomIDE or another project (§16). It kills, stops and reprioritises
 * nothing (§0, §37, §45).
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const compute = require(path.join(ROOT, 'server', 'src', 'computeNodes.js'));

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m',
};
const tty = process.stdout.isTTY;
const paint = (c, s) => (tty ? `${c}${s}${C.reset}` : String(s));

function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const takesValue = ['share', 'max-cores', 'max-ram', 'reserve', 'max-our-cores', 'set'].includes(key);
    if (takesValue) {
      const v = argv[i + 1];
      if (v == null || v.startsWith('--')) { out.flags[key] = true; }
      else { out.flags[key] = v; i += 1; }
    } else {
      out.flags[key] = true;
    }
  }
  return out;
}

function resolveUserId(db, ref) {
  const key = String(ref || '').trim();
  if (!key) return null;
  try {
    const byId = db.prepare('SELECT id FROM users WHERE id = ?').get(key);
    if (byId) return String(byId.id);
    const byEmail = db.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').get(key);
    if (byEmail) return String(byEmail.id);
  } catch { /* fall through */ }
  return null;
}

function getDb() {
  try { return require(path.join(ROOT, 'server', 'src', 'db.js')).getDb(); } catch (e) {
    console.error(`cannot open the shared DB: ${e.message}`);
    return null;
  }
}

function fmtRow(u) {
  const state = !u.enabled ? paint(C.dim, 'off') : u.instanceCores > 0 ? paint(C.green, 'lent') : paint(C.yellow, 'none');
  return [
    (u.email || u.userId).padEnd(34).slice(0, 34),
    String(u.device || '?').padEnd(22).slice(0, 22),
    String(u.os || '?').padEnd(10).slice(0, 10),
    String(u.cores).padStart(5),
    (u.memoryGb == null ? '?' : `${u.memoryGb}`).padStart(6),
    `${Math.round((u.share || 0) * 100)}%`.padStart(5),
    String(u.instanceCores).padStart(6),
    (u.instanceRamGb == null ? '?' : `${u.instanceRamGb}`).padStart(7),
    String(u.ourAllowanceCores).padStart(7),
    String(u.powerReturnedCores).padStart(9),
    state,
  ].join('  ');
}

function printTable(p) {
  const head = [
    'USER'.padEnd(34), 'DEVICE'.padEnd(22), 'OS'.padEnd(10),
    'CORES'.padStart(5), 'RAM GB'.padStart(6), 'SHARE'.padStart(5),
    'INST C'.padStart(6), 'INST RAM'.padStart(7), 'OUR CAP'.padStart(7),
    'POWER BK'.padStart(9), 'STATE',
  ].join('  ');
  console.log(paint(C.bold, 'Per-user instance cores'));
  console.log(paint(C.dim, `primary: ${p.ourCores} cores · ${p.ourMemGb} GB · ${p.activeUsers} active user(s)`));
  console.log('');
  console.log(paint(C.cyan, head));
  if (!p.users.length) {
    console.log(paint(C.dim, '  no registered CLI boxes with a measured core count yet'));
  } else {
    for (const u of p.users) console.log(fmtRow(u));
  }
  console.log('');
  console.log(
    `total lent to us: ${paint(C.green, String(p.users.reduce((n, u) => n + u.powerReturnedCores, 0)))} cores` +
    ` · our cores reserved for users: ${p.users.reduce((n, u) => n + u.ourAllowanceCores, 0)}/${p.ourCores}`
  );
  console.log(paint(C.dim, 'policy: server/data/compute-nodes.json (mode 600) · read with --json, change with --set'));
}

function main() {
  const argv = parseArgs(process.argv.slice(2));
  const f = argv.flags;
  const db = getDb();

  if (f['set']) {
    if (!db) { console.error('cannot resolve a user without the DB'); process.exit(1); }
    const ref = f['set'] === true ? argv._[0] : f['set'];
    const userId = resolveUserId(db, ref);
    if (!userId) { console.error(`unknown user: ${ref} (pass an id or an account email)`); process.exit(1); }
    const patch = {};
    if (f.share !== undefined) patch.share = f.share;
    if (f['max-cores'] !== undefined) patch.maxCores = f['max-cores'];
    if (f['max-ram'] !== undefined) patch.maxRamGb = f['max-ram'];
    if (f.reserve !== undefined) patch.reserveCores = f.reserve;
    if (f['max-our-cores'] !== undefined) patch.maxOurCores = f['max-our-cores'];
    if (f.disable) patch.enabled = false;
    if (f.enable) patch.enabled = true;
    if (!Object.keys(patch).length) {
      console.error('nothing to set — pass --share/--max-cores/--max-ram/--reserve/--max-our-cores/--enable/--disable');
      process.exit(1);
    }
    const res = compute.setUserPolicy(userId, patch);
    const p = compute.plan({ db });
    const row = p.users.find((u) => u.userId === userId);
    console.log(paint(C.green, `policy saved for ${ref}`), `→ ${JSON.stringify(res.policy)}`);
    if (row) console.log(`  now: ${row.instanceCores} instance core(s), ${row.instanceRamGb == null ? '?' : row.instanceRamGb} GB lent · our cap ${row.ourAllowanceCores}`);
    return;
  }

  const p = compute.plan({ db });

  if (f.apply) {
    compute.saveMeasured(p.users);
    console.log(paint(C.green, `measured allocation saved for ${p.users.length} user(s)`), '→ server/data/compute-nodes.json');
  }

  if (f.json) {
    process.stdout.write(`${JSON.stringify({
      ...p,
      powerReturnedCores: p.users.reduce((n, u) => n + u.powerReturnedCores, 0),
    }, null, 2)}\n`);
    return;
  }

  printTable(p);
}

main();
