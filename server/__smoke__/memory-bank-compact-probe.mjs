#!/usr/bin/env node
/* memory-bank compact probe — condense, clip, trim, index; never delete a memory.
 *
 * Owner, 2026-11-30: "create a script to help keep are memory banks messages
 * from getting full and neverfully deleting memorys always condense compact
 * prune never wipe always merge mems with #index etc for fast finding … dosent
 * erase memorys just keep them organized cliped cut etc".
 *
 * What this pins (against the real scripts/memory-bank-compact.cjs, run in a
 * throwaway memories dir — no live bank is touched):
 *   1. a dry run writes nothing (bank bytes are unchanged);
 *   2. entries carrying the SAME word-token set merge to one — order, case and
 *      punctuation differ, the fact does not;
 *   3. the canonical entry is the union's own: smallest id, union of tags,
 *      earlier timestamp, max confidence;
 *   4. two distinct facts that differ by a single token (two email addresses)
 *      are NEVER merged;
 *   5. every merged original is in the archive — no id disappears;
 *   6. an over-cap bank has its lowest-value entries (lowest confidence, then
 *      oldest) moved to the archive, never shift-dropped;
 *   7. every id the run read is either still active or archived (the proof);
 *   8. the index holds active AND archived entries with correct counts;
 *   9. --find reaches a memory by id, by #id, by tag and by bank name;
 *  10. --index alone refreshes the index without touching a bank;
 *  11. clipping is opt-in: by default a long observation is untouched, and
 *      --clip-max archives the original text it shortens;
 *  12. a half-written bank is skipped, never overwritten.
 *
 * Run: node server/__smoke__/memory-bank-compact-probe.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const COMPACT = path.join(root, 'scripts/memory-bank-compact.cjs');

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`✔ ${name}`); }
  else { fail++; console.log(`✘ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const run = (args) => execFileSync(process.execPath, [COMPACT, ...args], { encoding: 'utf8' });
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const ids = (list) => list.map((e) => String(e.id)).sort();
const mkBank = (memDir, rel, file, entries) => {
  const dir = rel ? path.join(memDir, rel.split('/').join(path.sep), 'banks') : path.join(memDir, 'banks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), JSON.stringify(entries, null, 2));
  return path.join(dir, file);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-compact-probe-'));

try {
  // ---- fixture: one bank exercising merge, keep-apart, and trim -----------
  const DUP_A = 'The gateway listens on port 8081 and proxies the HLS stream.';
  const DUP_B = 'the   GATEWAY listens on port 8081, and proxies the hls stream';  // same tokens
  const MAIL_A = 'Client contact is alpha@example.com for billing questions.';
  const MAIL_B = 'Client contact is bravo@example.com for billing questions.';      // differs by one token
  const entries = [
    { id: 'm10', timestamp: '2026-01-10T00:00:00Z', tags: ['a', 'shared'], observation: DUP_A, type: 'pattern', confidence: 0.4 },
    { id: 'm02', timestamp: '2026-01-05T00:00:00Z', tags: ['b', 'shared'], observation: DUP_B, type: 'pattern', confidence: 0.9 },
    { id: 'm20', timestamp: '2026-02-01T00:00:00Z', tags: ['mail'], observation: MAIL_A, type: 'fact', confidence: 0.7 },
    { id: 'm21', timestamp: '2026-02-02T00:00:00Z', tags: ['mail'], observation: MAIL_B, type: 'fact', confidence: 0.7 },
    { id: 'm30', timestamp: '2025-06-01T00:00:00Z', tags: ['low'], observation: 'A low confidence note about nothing much.', type: 'note', confidence: 0.1 },
    { id: 'm31', timestamp: '2025-07-01T00:00:00Z', tags: ['low'], observation: 'Another low confidence note about something else.', type: 'note', confidence: 0.1 },
    { id: 'm32', timestamp: '2025-08-01T00:00:00Z', tags: ['low'], observation: 'A third low confidence note about other things.', type: 'note', confidence: 0.1 },
    { id: 'm40', timestamp: '2026-03-01T00:00:00Z', tags: ['keep'], observation: 'This entry must survive because it is recent and trusted.', type: 'fact', confidence: 0.95 },
  ];
  const bank = mkBank(tmp, '', 'patterns.json', entries);
  const before = fs.readFileSync(bank, 'utf8');

  // 1. dry run changes nothing
  const dry = run(['--mem-dir', tmp]);
  check('dry run writes nothing', fs.readFileSync(bank, 'utf8') === before, 'bank bytes changed');
  check('dry run reports the merge it would do', /\d+ merged/.test(dry) && /total 8 → 7/.test(dry) && /nothing was written/.test(dry), dry.trim().split('\n').slice(-1)[0]);

  // 2-3. apply: merge token-identical, canonical = union rule
  const applied = run(['--mem-dir', tmp, '--apply', '--keep', '6']);
  const after = readJson(bank);
  const dupes = after.filter((e) => String(e.observation).toLowerCase().includes('gateway listens'));
  check('token-identical entries merge to exactly one', dupes.length === 1, `found ${dupes.length}`);
  const canon = dupes[0];
  check('canonical keeps the smaller id', String(canon.id) === 'm02', `id ${canon && canon.id}`);
  check('canonical keeps the union of tags', ['a', 'b', 'shared', 'merged'].every((t) => canon.tags.includes(t)), JSON.stringify(canon.tags));
  check('canonical keeps the earlier timestamp', canon.timestamp === '2026-01-05T00:00:00Z', canon.timestamp);
  check('canonical keeps the max confidence', Number(canon.confidence) === 0.9, String(canon.confidence));

  // 4. distinct facts stay apart
  const mails = after.filter((e) => String(e.observation).includes('example.com'));
  check('two facts differing by one token are never merged', mails.length === 2 && ids(mails).join(',') === 'm20,m21', JSON.stringify(ids(mails)));

  // 5-7. archive holds every original; nothing lost
  const archRoot = path.join(tmp, 'banks-archive');
  const stamps = fs.readdirSync(archRoot);
  const archived = stamps.flatMap((s) => readJson(path.join(archRoot, s, '_owner', 'patterns.json')));
  const allIds = new Set([...ids(after), ...ids(archived)]);
  check('every original id is still findable (active ∪ archive)', ids(entries).every((id) => allIds.has(id)), `missing ${ids(entries).filter((id) => !allIds.has(id)).join(',')}`);
  check('merged originals are archived, not dropped', ids(archived).includes('m02') && ids(archived).includes('m10'));
  check('apply prints the no-memory-lost proof', /✓ no memory lost/.test(applied), applied.trim().split('\n').slice(-2)[0]);

  // 6. trim moves lowest confidence, then oldest
  check('over-cap bank is trimmed to --keep', after.length === 6, `len ${after.length}`);
  const trimmedIds = ids(archived).filter((id) => !['m02', 'm10'].includes(id));
  check('trim evicts the lowest-confidence entries first', trimmedIds.length === 1 && trimmedIds[0] === 'm30', `evicted ${trimmedIds.join(',')}`);
  check('the trusted recent entry survives the trim', after.some((e) => e.id === 'm40'));

  // 8. index covers active and archived
  const index = readJson(path.join(tmp, 'bank-index.json'));
  const rows = Object.values(index.entries);
  const archivedOnly = new Set(ids(archived).filter((id) => !ids(after).includes(id)));
  check('index holds active AND archive-only entries', index.counts.active === after.length && index.counts.archived === archivedOnly.size, JSON.stringify(index.counts));
  check('index total equals active + archived', index.counts.total === index.counts.active + index.counts.archived);
  check('an archived entry is labelled with its stamp', rows.some((r) => r.archivedAt && r.id === 'm30'));
  check('a canonical that is still live is not reported as archived', rows.find((r) => r.id === 'm02').archivedAt === null);
  check('the index counts distinct memories, not active+archive copies', index.counts.total === new Set(rows.map((r) => r.id)).size, JSON.stringify(index.counts));
  // A second run archives the same ids under a new stamp; the count must not grow.
  run(['--mem-dir', tmp, '--apply', '--keep', '6']);
  const index2 = readJson(path.join(tmp, 'bank-index.json'));
  const rows2 = Object.values(index2.entries);
  check('a second archive stamp does not double-count an id', index2.counts.total === index.counts.total && rows2.length === rows.length, JSON.stringify({ before: index.counts, after: index2.counts }));

  // 9. find by id / #id / tag / bank name
  const byId = run(['--mem-dir', tmp, '--find', 'm40']);
  const byHash = run(['--mem-dir', tmp, '--find', '#m40']);
  const byTag = run(['--mem-dir', tmp, '--find', 'keep']);
  const byBank = run(['--mem-dir', tmp, '--find', 'patterns']);
  check('--find reaches a memory by id', byId.includes('#m40'));
  check('--find accepts the #id form the operator types', byHash.includes('#m40'));
  check('--find reaches a memory by tag', byTag.includes('#m40'));
  check('--find lists a bank by its own name', byBank.includes('_owner/patterns'));

  // 9b. the cap archive memory-bank-add writes is findable too
  fs.mkdirSync(path.join(tmp, 'banks-archive'), { recursive: true });
  fs.appendFileSync(path.join(tmp, 'banks-archive', 'tools-commands.jsonl'),
    JSON.stringify({ id: 'cap01', observation: 'An entry evicted at the cap by memory-bank-add.', tags: ['cap'], type: 'note', evictedAt: '2026-05-01T00:00:00Z' }) + '\n');
  run(['--mem-dir', tmp, '--index']);
  check('an entry evicted at the cap is findable by #id', run(['--mem-dir', tmp, '--find', '#cap01']).includes('#cap01'));

  // 10. --index alone does not touch a bank
  const bytes = fs.readFileSync(bank, 'utf8');
  run(['--mem-dir', tmp, '--index']);
  check('--index refreshes the index without changing a bank', fs.readFileSync(bank, 'utf8') === bytes);

  // 11. clipping is opt-in and archives the original text
  const long = 'x'.repeat(500);
  const clipBank = mkBank(tmp, '', 'long.json', [{ id: 'L1', timestamp: '2026-04-01T00:00:00Z', tags: [], observation: long, type: 'fact', confidence: 0.9 }]);
  run(['--mem-dir', tmp, '--apply', '--keep', '300']);
  const longAfterDefault = readJson(clipBank)[0].observation;
  check('clipping is off by default (text untouched)', longAfterDefault.length === 500, `len ${longAfterDefault.length}`);
  run(['--mem-dir', tmp, '--apply', '--keep', '300', '--clip-max', '80']);
  const longAfterClip = readJson(clipBank)[0];
  check('--clip-max shortens the active observation', longAfterClip.observation.length < 100 && longAfterClip.tags.includes('clipped'), `len ${longAfterClip.observation.length}`);
  const clipArchive = fs.readdirSync(archRoot).flatMap((s) => {
    const p = path.join(archRoot, s, '_owner', 'long.json');
    return fs.existsSync(p) ? readJson(p) : [];
  });
  check('the clipped original is archived in full', clipArchive.some((e) => e.id === 'L1' && String(e.observation).length === 500));

  // 12. a half-written bank is skipped, never overwritten
  const hw = path.join(tmp, 'banks', 'half-written.json');
  fs.writeFileSync(hw, '{"not":"an array"');
  const hwBytes = fs.readFileSync(hw, 'utf8');
  run(['--mem-dir', tmp, '--apply', '--keep', '300']);
  check('a half-written bank is skipped, never overwritten', fs.readFileSync(hw, 'utf8') === hwBytes);
} catch (err) {
  fail++;
  console.log(`✘ probe threw — ${err.message}`);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
