// Pins the memory-bank storage contract after the 2026-12-29 fix:
//   - a bank never grows past BANK_CAP
//   - whatever the cap displaces is ARCHIVED, never destroyed
//   - the archive is content-keyed, so repeated trims don't duplicate
//   - recall output stays bounded no matter how big the bank gets
//
// Runs entirely against a throwaway HAKSTER_HOME, so no live bank file is read
// or written. HAKSTER_HOME must be set BEFORE autolearn is required — the
// module resolves its dirs (and the bank caps) at load time.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-bank-overflow-'));
process.env.HAKSTER_HOME = HOME;

const require = createRequire(import.meta.url);
const al = require(path.join(process.cwd(), 'server/src/agent/autolearn.js'));

const BANKS = path.join(HOME, '.hakster', 'memories', 'banks');
const OVERFLOW = path.join(HOME, '.hakster', 'memories', 'banks-overflow');
const SECTION = 'Project Facts';
const BANK_FILE = path.join(BANKS, 'project-facts.json');
const OVERFLOW_FILE = path.join(OVERFLOW, 'project-facts.json');

function seed(count, round = 'a') {
  fs.mkdirSync(BANKS, { recursive: true });
  const now = Date.now();
  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      id: `seed-${round}-${i}`,
      timestamp: new Date(now - (count - i) * 1000).toISOString(),
      tags: ['seed'],
      observation: `seed observation ${round}${i} distinctive token${round}${i} marker${round}${i}`,
      type: 'project',
      confidence: 0.6,
    });
  }
  fs.writeFileSync(BANK_FILE, JSON.stringify(entries));
  return entries;
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('cap is raised well clear of the ~1000 working set', () => {
  assert.ok(al.BANK_CAP >= 1000, `BANK_CAP too low to hold 1000: ${al.BANK_CAP}`);
});

test('write above the cap trims to the cap and keeps the newest entry', () => {
  seed(al.BANK_CAP + 6);
  al.persistBank(null, SECTION, [{
    observation: 'brand new fact that must survive the trim zzz',
    type: 'project',
    confidence: 0.9,
  }]);

  const bank = readJson(BANK_FILE);
  assert.equal(bank.length, al.BANK_CAP, 'bank must be exactly at the cap');
  assert.ok(bank.some((e) => e.observation.includes('brand new fact')), 'newest entry kept');
});

test('displaced entries land in the overflow archive, not the void', () => {
  const overflow = readJson(OVERFLOW_FILE);
  // BANK_CAP+6 seeded + 1 new = BANK_CAP+7, so 7 are displaced.
  assert.equal(overflow.length, 7, 'every displaced entry archived');
  assert.ok(overflow.some((e) => e.observation.includes('seed observation a0')), 'oldest seeded entry recovered');
  assert.ok(overflow.every((e) => e.archivedFrom === SECTION), 'provenance recorded');
  assert.ok(overflow.every((e) => typeof e.archivedAt === 'string'), 'archive timestamp recorded');
});

test('a second trim archives more without duplicating the first', () => {
  seed(al.BANK_CAP + 6, 'b'); // re-seed to the cap again with distinct entries
  al.persistBank(null, SECTION, [{
    observation: 'second brand new fact after reseed qqq',
    type: 'project',
    confidence: 0.9,
  }]);
  const overflow = readJson(OVERFLOW_FILE);
  assert.equal(overflow.length, 14, 'first 7 preserved, 7 new ones added, no duplicates');
  const keys = overflow.map((e) => e.observation.slice(0, 120).toLowerCase());
  assert.equal(new Set(keys).size, keys.length, 'archive is content-keyed');
});

test('recall output stays bounded however big the bank is', () => {
  const digest = al.pullMemoryBanks(null, { query: 'seed observation', maxChars: 1500 });
  assert.ok(typeof digest === 'string');
  assert.ok(digest.length <= 1600, `digest must stay within the char budget, got ${digest.length}`);
});

test('a bank under the cap never touches the archive', () => {
  fs.rmSync(OVERFLOW_FILE, { force: true });
  seed(50);
  al.persistBank(null, SECTION, [{ observation: 'small bank write nnn', type: 'project', confidence: 0.7 }]);
  assert.equal(readJson(BANK_FILE).length, 51);
  assert.equal(fs.existsSync(OVERFLOW_FILE), false, 'no archive created when nothing is evicted');
});

// --- raw store (raw_memories.json) has the same guard as the banks ---------

const RAW_FILE = path.join(HOME, '.hakster', 'memories', 'raw_memories.json');
const RAW_OVERFLOW = path.join(HOME, '.hakster', 'memories', 'raw-overflow', 'raw-memories.json');

function seedRaw(count, round = 'r') {
  fs.mkdirSync(path.dirname(RAW_FILE), { recursive: true });
  const seeded = [];
  for (let i = 0; i < count; i++) {
    seeded.push({
      id: `raw-${round}-${i}`,
      timestamp: new Date(Date.now() - (count - i) * 1000).toISOString(),
      turn: i,
      phase: 'THINK',
      tags: ['seed'],
      observation: `raw observation ${round}${i} distinctive marker${round}${i}`,
      type: 'fact',
      confidence: 0.5,
    });
  }
  fs.writeFileSync(RAW_FILE, JSON.stringify(seeded));
}

// addRawMemory merges anything whose tag Jaccard clears 0.5 OR whose bigram
// similarity clears 0.6 — so each fixture gets a distinct tag and a
// high-entropy observation. Ids only differ by one digit, which would otherwise
// look like a duplicate of the previous fixture.
function uniqWord(seed) {
  let h = 2166136261;
  for (const ch of seed) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + (Math.imul(h, 2654435761) >>> 0).toString(36);
}
const rawEntry = (id) => ({
  id,
  timestamp: new Date().toISOString(),
  turn: 1,
  phase: 'ACT',
  tags: [`fresh-${id}`],
  observation: `n ${uniqWord(id)}`,
  type: 'fact',
  confidence: 0.7,
});

test('raw store eviction archives the displaced entry, not the void', () => {
  seedRaw(al.RAW_MEMORY_LIMIT);
  assert.equal(al.addRawMemory(rawEntry('raw-new-1'), null), true);
  assert.equal(readJson(RAW_FILE).length, al.RAW_MEMORY_LIMIT, 'raw store holds at its limit');
  const arch = readJson(RAW_OVERFLOW);
  assert.equal(arch.length, 1, 'exactly the evicted entry archived');
  assert.equal(arch[0].id, 'raw-r-0', 'the oldest entry is the archived one');
  assert.equal(typeof arch[0].archivedAt, 'string', 'archive timestamp recorded');
});

test('raw archive is id-keyed, so repeated evictions never duplicate', () => {
  assert.equal(al.addRawMemory(rawEntry('raw-new-2'), null), true);
  assert.equal(al.addRawMemory(rawEntry('raw-new-3'), null), true);
  const arch = readJson(RAW_OVERFLOW);
  assert.equal(arch.length, 3, 'each eviction adds exactly one entry');
  const ids = arch.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate ids in the archive');
});

test('a raw store under the limit never touches its archive', () => {
  fs.rmSync(RAW_OVERFLOW, { force: true });
  seedRaw(10);
  al.addRawMemory(rawEntry('raw-small'), null);
  assert.equal(readJson(RAW_FILE).length, 11);
  assert.equal(fs.existsSync(RAW_OVERFLOW), false, 'no raw archive when nothing is evicted');
});
