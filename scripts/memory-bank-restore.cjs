#!/usr/bin/env node
'use strict';

/*
 * memory-bank-restore.cjs — put back what the old bank cap silently deleted.
 *
 * Why this exists (2026-12-29): autolearn.js trimmed every bank to 300 entries
 * with `while (all.length > BANK_CAP) all.shift()` — drop-oldest, no archive.
 * The two-box sync union (memory-bank-union.cjs) is content-keyed and uncapped,
 * so it kept restoring the pre-trim copies and the next write ate them again.
 * Measured against this box's own snapshots:
 *
 *   bank                            live   recoverable
 *   project-facts.json               305          +155
 *   lessons-anti-patterns.json       336           +45
 *   infrastructure-network.json       21            +7
 *   patterns.json                     86            +2
 *   TOTAL                            967          +209
 *
 * Nothing is invented: every recovered entry comes from a copy the sync already
 * archived under memories/banks-sync-backup/<stamp>/. The cap is now 1200 and a
 * trim archives instead of destroying, so this is a one-time repair, not a
 * recurring sweep.
 *
 * How it stays safe:
 *   - DRY RUN by default. Nothing is written without --apply.
 *   - The live write goes through memory-bank-union.cjs --merge-from, the same
 *     content-keyed union the two-box sync uses, so every touched bank is
 *     archived under banks-sync-backup/<stamp>/ and swapped atomically.
 *   - Union only: a live entry the snapshots lack is kept, never replaced.
 *   - --mem-dir is explicit so this can repair the Lenovo box's banks too.
 *
 * Usage
 *   node scripts/memory-bank-restore.cjs                        # dry run, local box
 *   node scripts/memory-bank-restore.cjs --apply                # merge into live banks
 *   node scripts/memory-bank-restore.cjs --mem-dir DIR --apply  # repair another box's banks
 *   node scripts/memory-bank-restore.cjs --json
 * Exits: 0 ok · 2 read/usage error.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const flag = (n, fb) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : fb; };

const HOME = process.env.HAKSTER_HOME || os.homedir();
const MEM_DIR = flag('--mem-dir', path.join(HOME, '.hakster', 'memories'));
const LIVE = path.join(MEM_DIR, 'banks');
const SNAPS = path.join(MEM_DIR, 'banks-sync-backup');
const APPLY = has('--apply');
const JSON_OUT = has('--json');
const UNION = path.join(__dirname, 'memory-bank-union.cjs');

// The same key memory-bank-union.cjs uses, so the recovery set collapses
// exactly the duplicates the final merge would collapse anyway.
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
function contentKey(e) {
  const text = e.observation || e.text || e.title || e.value || '';
  const key = norm(text);
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)
    : 'id:' + String(e.id || crypto.createHash('sha256').update(JSON.stringify(e)).digest('hex').slice(0, 24));
}
const ts = (e) => Date.parse(e.timestamp || e.bankedAt || '') || 0;

function readJsonArray(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function main() {
  if (!fs.existsSync(LIVE)) return fail(`no live banks at ${LIVE}`);
  if (!fs.existsSync(SNAPS)) return fail(`no snapshots at ${SNAPS}`);

  const banks = fs.readdirSync(LIVE).filter((f) => f.endsWith('.json') && !/\.bak[-.]/.test(f)).sort();
  const live = {};
  for (const b of banks) live[b] = readJsonArray(path.join(LIVE, b));

  const snaps = fs.readdirSync(SNAPS, { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => d.name).sort();
  if (snaps.length === 0) return fail(`snapshot dir is empty: ${SNAPS}`);

  // Union every snapshot per bank, content-keyed — snapshots are append-only
  // history, so the merge is order-independent.
  const recovered = {};
  for (const b of banks) {
    const byKey = new Map();
    for (const s of snaps) {
      const file = path.join(SNAPS, s, b);
      if (!fs.existsSync(file)) continue;
      for (const e of readJsonArray(file)) {
        if (!e || typeof e !== 'object') continue;
        const k = contentKey(e);
        const prev = byKey.get(k);
        // earliest timestamp / smallest id wins, matching the union helper
        if (!prev || ts(e) < ts(prev) || (ts(e) === ts(prev) && String(e.id) < String(prev.id))) byKey.set(k, e);
      }
    }
    recovered[b] = [...byKey.values()].sort((a, b2) => ts(b2) - ts(a));
  }

  const report = { liveTotal: 0, recoveredTotal: 0, unionTotal: 0, banks: {} };
  const recoveryDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hk-bank-recovery-')), 'banks');
  fs.mkdirSync(recoveryDir, { recursive: true });

  for (const b of banks) {
    const liveKeys = new Set(live[b].map(contentKey));
    const union = new Map();
    for (const e of recovered[b]) union.set(contentKey(e), e);
    for (const e of live[b]) union.set(contentKey(e), e); // live wins on a shared key
    const added = [...union.keys()].filter((k) => !liveKeys.has(k)).length;
    report.liveTotal += live[b].length;
    report.recoveredTotal += recovered[b].length;
    report.unionTotal += union.size;
    report.banks[b] = { live: live[b].length, inSnapshots: recovered[b].length, union: union.size, added };
    fs.writeFileSync(path.join(recoveryDir, b), JSON.stringify(recovered[b], null, 2));
  }
  report.delta = report.unionTotal - report.liveTotal;
  report.recoveryDir = recoveryDir;
  report.applied = false;

  // The live write is the audited helper's, never this script's.
  if (APPLY && report.delta > 0) {
    const res = spawnSync(process.execPath, [UNION, '--merge-from', recoveryDir, '--target', LIVE, '--json'], {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, HAKSTER_HOME: HOME },
    });
    let merged = null;
    try { merged = JSON.parse(res.stdout); } catch { merged = null; }
    report.applied = true;
    report.merge = merged || { ok: false, stderr: String(res.stderr || '').slice(0, 300), status: res.status };
    report.finalTotal = merged && typeof merged.total === 'number' ? merged.total : null;
  }

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${APPLY ? 'RESTORE' : 'DRY RUN'}  ${LIVE}`);
    console.log(`  snapshots scanned: ${snaps.length}  (${snaps[0]} .. ${snaps[snaps.length - 1]})`);
    console.log('');
    console.log(`  ${'bank'.padEnd(30)} ${'live'.padStart(5)} ${'snap'.padStart(6)} ${'union'.padStart(6)} ${'+'.padStart(5)}`);
    for (const [b, r] of Object.entries(report.banks)) {
      console.log(`  ${b.replace(/\.json$/, '').padEnd(30)} ${String(r.live).padStart(5)} ${String(r.inSnapshots).padStart(6)} ${String(r.union).padStart(6)} ${String(r.added).padStart(5)}`);
    }
    console.log(`  ${'TOTAL'.padEnd(30)} ${String(report.liveTotal).padStart(5)} ${String(report.recoveredTotal).padStart(6)} ${String(report.unionTotal).padStart(6)} ${String(report.delta).padStart(5)}`);
    if (!APPLY) {
      console.log('\n  nothing written — re-run with --apply to merge the recovery set into the live banks');
    } else if (report.merge && report.merge.ok !== false) {
      console.log(`\n  applied: ${report.merge.added ?? '?'} added, total now ${report.finalTotal ?? '?'}`);
      const stamp = report.merge.stamp;
      if (stamp) console.log(`  pre-merge copies: ${path.join(MEM_DIR, 'banks-sync-backup', stamp)}`);
    } else {
      console.log(`\n  merge FAILED: ${report.merge && (report.merge.error || report.merge.stderr) || 'unknown'}`);
    }
  }

  fs.rmSync(path.dirname(recoveryDir), { recursive: true, force: true });
  process.exit(report.applied && report.merge && report.merge.ok === false ? 2 : 0);
}

function fail(msg) {
  if (JSON_OUT) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.log(`error: ${msg}`);
  process.exit(2);
}

main();
