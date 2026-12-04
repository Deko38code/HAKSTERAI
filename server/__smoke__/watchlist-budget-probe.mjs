#!/usr/bin/env node
'use strict';
/*
 * watchlist-budget-probe.mjs — pins the sentinel watchlist's guards and its poll budget.
 *
 * Spec: docs/trading/watchlist-expansion-spec.md (§5). No network, no writes into server/data:
 * the real watchlist()/addToken() functions are sliced out of kimchiBot.js and run against a
 * temporary directory, so the assertions fail if the shipped guard is ever weakened.
 *
 *   node server/__smoke__/watchlist-budget-probe.mjs
 */

import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '../src/kimchiBot.js');
const KIMCHI = 'CSocnzcRpgSCr1naKcNTieWZUxb6rABe45j844m7pump';
const CYCLE_BUDGET_CAP = 60;

let checks = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  checks++;
};

// ---- slice the real implementation out of the shipped file --------------------------------
const source = fs.readFileSync(SRC, 'utf8');

function slice(startMarker, endMarker, label) {
  const a = source.indexOf(startMarker);
  // Search for the end marker from the start marker: the file holds earlier `];` arrays.
  const b = a === -1 ? -1 : source.indexOf(endMarker, a + startMarker.length);
  assert.ok(a !== -1 && b > a, `could not slice ${label} from kimchiBot.js`);
  return source.slice(a, b);
}

const seedSrc = slice('const SEED_WATCHLIST = [', '];', 'SEED_WATCHLIST') + '];';
const fsHelpers = slice('function ensureDir()', 'const nowIso', 'fs helpers');
const watchSrc = slice('function watchlist()', '// ---- read views', 'watchlist/addToken');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'watchlist-probe-'));
const WATCHLIST_FILE = path.join(tmp, 'watchlist.json');
const STATE_FILE = path.join(tmp, 'state.json');
const DATA_DIR = tmp;

// The sliced functions close over these names, exactly as they do in the module.
const build = new Function(
  'fs', 'path', 'DATA_DIR', 'WATCHLIST_FILE', 'STATE_FILE',
  `${fsHelpers}\n${seedSrc}\n${watchSrc}\nreturn { watchlist, addToken };`,
);
const { watchlist, addToken } = build(fs, path, DATA_DIR, WATCHLIST_FILE, STATE_FILE);

// ---- P3/P4: an absent or empty file falls back to the shipped seed -------------------------
const seeded = watchlist();
ok(seeded.length === 1, 'an absent watchlist file falls back to the one-entry seed');
ok(seeded[0].address === KIMCHI && seeded[0].label === 'KIMCHI', 'the seed is KIMCHI');
ok(fs.existsSync(WATCHLIST_FILE), 'the seed is written out on first read');

fs.writeFileSync(WATCHLIST_FILE, '[]\n');
const fromEmpty = watchlist();
ok(fromEmpty.length === 1 && fromEmpty[0].label === 'KIMCHI', 'an empty watchlist file falls back to the seed');

// ---- P5: adding keeps existing entries and writes valid JSON atomically -------------------
const NEW = '6BtodjPi4BaFPecCpKFxvSiwXLtsh4PmLJKUGqSycvi3';
const added = addToken({ address: NEW, label: 'PROBE' });
ok(added.added === true, 'a valid new mint is added');
const after = watchlist();
ok(after.length === 2, 'the watchlist grew to two entries');
ok(after[0].address === KIMCHI, 'the existing entry is preserved first');
ok(after[1].address === NEW, 'the new entry is appended');
ok(JSON.parse(fs.readFileSync(WATCHLIST_FILE, 'utf8')).length === 2, 'the written file parses');
ok(!fs.existsSync(WATCHLIST_FILE + '.tmp'), 'no temp file is left behind (atomic rename)');

// ---- P6/P7: duplicates are a no-op, a bad mint is refused --------------------------------
const dup = addToken({ address: NEW, label: 'AGAIN' });
ok(dup.added === false && dup.reason === 'already watched', 'a duplicate address is refused');
ok(watchlist().length === 2, 'a duplicate does not grow the list');

let threw = null;
try {
  addToken({ address: 'not-a-mint', label: 'BAD' });
} catch (e) {
  threw = e;
}
ok(threw && /invalid Solana mint address/.test(threw.message), 'an invalid mint is rejected');
ok(watchlist().length === 2, 'a rejected mint does not grow the list');

// ---- append-only: adding a token never touches recorded history --------------------------
ok(!/snapshots|SNAP_FILE|appendJsonl/.test(watchSrc), 'adding/removing a token never writes snapshot history');

// ---- P1: the poll budget math ------------------------------------------------------------
// One DexScreener call + one cadence RPC per entry, plus one call per tracked account and one
// extra per token-kind account (getTokenAccountsByOwner). Holder data rides its own 10-min clock.
const callsPerEntry = (cfg) => {
  const acc = Array.isArray(cfg.watchAccounts) ? cfg.watchAccounts : [];
  return 2 + acc.length + acc.filter((a) => a && a.kind === 'token').length;
};
ok(callsPerEntry({ watchAccounts: [{ kind: 'token' }, { kind: 'sol' }] }) === 5, 'a 2-account entry costs 5 calls');
ok(callsPerEntry({}) === 2, 'a bare entry costs 2 calls');
ok(10 * callsPerEntry({}) === 20 && 20 <= CYCLE_BUDGET_CAP, '10 bare entries stay inside the cap');
ok(11 * callsPerEntry({}) === 22 && 22 <= CYCLE_BUDGET_CAP, '11 bare entries still fit (warning zone, not a hard stop)');

// ---- the live watchlist, as shipped, stays inside the budget ------------------------------
const LIVE = path.resolve(here, '../data/kimchi-bot/watchlist.json');
const live = JSON.parse(fs.readFileSync(LIVE, 'utf8'));
const liveCalls = live.reduce((n, e) => n + callsPerEntry(e), 0);
ok(live.length >= 2, `the shipped watchlist has ${live.length} entries (comparison class, not n=1)`);
ok(liveCalls <= CYCLE_BUDGET_CAP, `the shipped watchlist costs ${liveCalls} calls/cycle, inside the ${CYCLE_BUDGET_CAP} cap`);
ok(live.every((e) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(e.address)), 'every shipped entry is a valid Solana mint');
ok(live.some((e) => e.address === KIMCHI), 'KIMCHI is still watched');
ok(new Set(live.map((e) => e.address)).size === live.length, 'no duplicate addresses in the shipped watchlist');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`watchlist-budget probe: ${checks}/${checks} checks pass · shipped watchlist ${live.length} entries · ${liveCalls} calls/cycle (cap ${CYCLE_BUDGET_CAP})`);
