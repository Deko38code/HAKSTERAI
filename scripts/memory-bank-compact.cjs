#!/usr/bin/env node
'use strict';

/*
 * memory-bank-compact.cjs
 *
 * Owner, 2026-11-30: "we need to create a script to help keep are memory banks
 * messages from getting full and neverfully deleting memorys always condense
 * compact prune never wipe always merge mems with #index etc for fast finding
 * ... dosent erase memorys just keep them organized cliped cut etc".
 *
 * The subject is the bank the CLI's ◈ header counts:
 *   ~/.hakster/memories/banks/<section-slug>.json        (this box's owner)
 *   ~/.hakster/memories/users/<slug>/banks/<bank>.json   (a signed-in paid user)
 * Each entry is { id, timestamp, tags, observation, type, confidence, bankedAt }.
 *
 * Why a compactor exists: the server's own bank writer
 * (server/src/agent/autolearn.js `while (all.length > BANK_CAP) all.shift()`)
 * and scripts/memory-bank-add.cjs both DROP the oldest entry when a bank passes
 * BANK_CAP = 300. That is a real wipe. This script never wipes:
 *
 *   - CONDENSE  entries that carry the SAME set of word tokens (order and
 *               punctuation ignored) are merged into the one canonical entry
 *               the union would keep (smallest id, union of tags, earlier
 *               timestamp, max confidence). The other originals are ARCHIVED,
 *               not dropped. Two entries that differ by any token — two email
 *               addresses, two ids, two numbers — are distinct facts and are
 *               never merged (measured 2026-11-30: the banks' near-identical
 *               account lines differ only by their address).
 *   - CLIP      (opt-in) an over-long observation is shortened in the active
 *               bank and the full text is ARCHIVED (--clip-max N). Off by
 *               default: clipping changes the content key, so it must be run on
 *               both boxes or the union re-adds the original from the other.
 *   - TRIM      a bank still past BANK_CAP after condensing has its lowest-value
 *               entries (lowest confidence, then oldest) MOVED to the archive
 *               until it fits — pre-empting the server's destructive shift().
 *   - INDEX     every active AND archived entry is written to
 *               ~/.hakster/memories/bank-index.json keyed by id, with bank,
 *               tags, type, confidence and a short snippet, so a memory is
 *               found fast (#id / --find) wherever it lives.
 *
 * The one guarantee, verified after every --apply: no original id disappears.
 * Every entry the run read is either still in an active bank or in that run's
 * archive. Nothing is ever deleted; it is only reorganised.
 *
 * Archive:      ~/.hakster/memories/banks-archive/<stamp>/<root>/<bank>.json
 * Archive mode: 0600, append-only across a run (a stamp is never reused).
 *
 * Determinism: the merge rule is the union's own (smallest id wins, tags
 * unioned, earlier timestamp, max confidence), so both boxes derive identical
 * banks from identical input. Token-set clustering is order-independent.
 *
 * It prints COUNTS ONLY — never an observation's text (§9, §23), except the
 * snippets a deliberate --find returns.
 *
 *   node scripts/memory-bank-compact.cjs                 # dry-run plan, writes nothing
 *   node scripts/memory-bank-compact.cjs --apply         # condense + trim + archive + index
 *   node scripts/memory-bank-compact.cjs --index         # build the index only (no bank change)
 *   node scripts/memory-bank-compact.cjs --list          # per-bank counts and % of cap
 *   node scripts/memory-bank-compact.cjs --find "<q>"    # fast lookup in the index/banks
 *   ... --keep 300 --clip-max 0 --json --mem-dir DIR
 *
 * Exit 0 on success/no-op, 1 on failure, 2 on usage error.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// A closed pipe (e.g. `... --find x | head`) must end quietly, not crash.
process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(0); });

const BANK_CAP = 300;                 // autolearn.js BANK_CAP — the server's drop threshold
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 15000;
const SNIPPET_LEN = 140;
const INDEX_VERSION = 1;

// ---- paths -----------------------------------------------------------------

function memDirFor(arg) {
  if (arg) return path.resolve(arg);
  return path.join(process.env.HAKSTER_HOME || os.homedir(), '.hakster', 'memories');
}

function bankSlug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Every bank root under a memories dir: '' (owner) plus users/<slug>. */
function bankRoots(memDir) {
  const roots = [];
  if (fs.existsSync(path.join(memDir, 'banks'))) roots.push({ rel: '', dir: path.join(memDir, 'banks') });
  const usersDir = path.join(memDir, 'users');
  let users = [];
  try { users = fs.readdirSync(usersDir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { users = []; }
  for (const u of users.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const dir = path.join(usersDir, u.name, 'banks');
    if (fs.existsSync(dir)) roots.push({ rel: path.posix.join('users', u.name), dir });
  }
  return roots;
}

function bankFiles(dir) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !/\.(bak|tmp)[-.]/.test(f)).sort(); }
  catch { return []; }
}

function readBank(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;   // non-array is not a bank
  } catch { return null; }                          // missing/half-written → caller decides
}

// ---- content identity (identical to scripts/memory-bank-union.cjs) ----------

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

function observationOf(e) {
  return e.observation || e.text || e.title || e.value || '';
}

function contentKey(e) {
  const key = norm(observationOf(e));
  return key ? sha(key).slice(0, 24) : 'id:' + String(e.id || sha(JSON.stringify(e)).slice(0, 24));
}

const tsOf = (e) => Date.parse(e.timestamp || e.bankedAt || '') || 0;

// ---- safe condensation ------------------------------------------------------
// Two entries are mergeable only when they carry the SAME set of lowercased
// word tokens (order and punctuation ignored). That collapses "the same fact
// written twice" and never collapses two distinct facts: two different email
// addresses / ids / numbers are different tokens, so those entries stay apart.

function tokenSet(text) {
  const set = new Set();
  for (const raw of norm(text).split(/[^a-z0-9@._-]+/)) {
    // `.` and `-` stay inside a token so an address or a host is one word
    // (`alpha@example.com`, `api-v2`), but at either END they are sentence
    // punctuation, not part of the fact: "stream." and "stream" are the same
    // token. Measured 2026-11-30 — without this, the same sentence banked with
    // and without a full stop never condensed.
    const t = raw.replace(/^[.-]+/, '').replace(/[.-]+$/, '');
    if (t) set.add(t);
  }
  return set;
}

// ---- merge rule (identical to the union's mergeEntry) -----------------------

function mergeEntry(a, b) {
  const canonIsA = String(a.id || '') <= String(b.id || '');
  const canon = canonIsA ? a : b;
  const other = canonIsA ? b : a;
  const tags = new Set();
  for (const t of [...(Array.isArray(a.tags) ? a.tags : []), ...(Array.isArray(b.tags) ? b.tags : [])]) {
    const s = String(t).trim();
    if (s) tags.add(s);
  }
  if (!tags.has('merged')) tags.add('merged');
  const out = { ...canon };
  out.tags = [...tags].sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : x.toLowerCase() > y.toLowerCase() ? 1 : 0));
  if (tsOf(other) && (!tsOf(canon) || tsOf(other) < tsOf(canon))) out.timestamp = other.timestamp || other.bankedAt;
  const conf = Math.max(Number(canon.confidence) || 0, Number(other.confidence) || 0);
  if (conf > 0) out.confidence = conf;
  return out;
}

// ---- lock + atomic write (identical pattern to memory-bank-add.cjs) --------

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { const fd = fs.openSync(lock, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); break; }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; }
      } catch { /* vanished between open and stat */ }
      if (Date.now() > deadline) throw new Error(`bank is locked (${path.basename(lock)})`);
      sleepMs(50);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lock); } catch { /* gone */ } }
}

function writeAtomic(file, entries) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o644 });
  fs.renameSync(tmp, file);
}

// ---- archive (never delete) -------------------------------------------------

function archivePath(memDir, stamp, rootRel, bankFile) {
  const rootPart = rootRel ? rootRel.split('/').join(path.sep) : '_owner';
  return path.join(memDir, 'banks-archive', stamp, rootPart, bankFile);
}

function archiveEntries(memDir, stamp, rootRel, bankFile, entries) {
  if (!entries.length) return null;
  const file = archivePath(memDir, stamp, rootRel, bankFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let existing = [];
  if (fs.existsSync(file)) {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(j)) existing = j; } catch { /* start fresh */ }
  }
  const ids = new Set(existing.map((e) => String(e.id)));
  for (const e of entries) if (!ids.has(String(e.id))) { existing.push(e); ids.add(String(e.id)); }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(existing, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

// ---- condensation -----------------------------------------------------------

/** Cluster one bank's entries by identical word-token set and merge each cluster.
 *  Order-independent: entries are bucketed in a stable pass and the canonical
 *  pick is by id, so both boxes derive the same result from the same input. */
function condense(entries) {
  const buckets = new Map();
  const order = [];
  for (const e of entries) {
    const toks = tokenSet(observationOf(e));
    if (!toks.size) {                 // no readable text — never merge, keep as-is
      const solo = '\u0000solo\u0000' + String(e.id || '') + '\u0000' + order.length;
      buckets.set(solo, [e]); order.push(solo); continue;
    }
    const sig = [...toks].sort().join('\u0001') + '\u0002' + String(e.type || '');
    if (!buckets.has(sig)) { buckets.set(sig, []); order.push(sig); }
    buckets.get(sig).push(e);
  }

  const kept = [];
  const archived = [];
  let mergedGroups = 0;
  for (const sig of order) {
    const group = buckets.get(sig);
    if (group.length === 1) { kept.push(group[0]); continue; }
    mergedGroups++;
    // Merge deterministically: start from the smallest id, fold the rest in.
    const sorted = group.slice().sort((x, y) => (String(x.id) < String(y.id) ? -1 : String(x.id) > String(y.id) ? 1 : 0));
    let canon = sorted[0];
    for (let k = 1; k < sorted.length; k++) canon = mergeEntry(canon, sorted[k]);
    kept.push(canon);
    for (const e of sorted) archived.push(e);   // every original is preserved
  }
  return { kept, archived, mergedGroups };
}

// ---- clip (opt-in) ----------------------------------------------------------

function clipEntries(entries, maxLen) {
  if (!maxLen || maxLen <= 0) return { entries, clipped: 0, originals: [] };
  const out = [];
  const originals = [];
  let clipped = 0;
  for (const e of entries) {
    const text = observationOf(e);
    if (text && text.length > maxLen) {
      const cut = text.slice(0, maxLen).replace(/\s+\S*$/, '') + ' …';
      const tags = Array.isArray(e.tags) ? e.tags.slice() : [];
      if (!tags.includes('clipped')) tags.push('clipped');
      out.push({ ...e, observation: cut, tags });
      originals.push(e);
      clipped++;
    } else {
      out.push(e);
    }
  }
  return { entries: out, clipped, originals };
}

// ---- trim (archive, never shift-drop) ---------------------------------------

/** Move lowest-value entries out of the active list until it is <= keep.
 *  Value = confidence (higher kept), then recency (newer kept). */
function trim(entries, keep) {
  if (entries.length <= keep) return { kept: entries, moved: [] };
  const ranked = entries.slice().sort((x, y) => {
    const cx = Number(x.confidence) || 0, cy = Number(y.confidence) || 0;
    if (cx !== cy) return cx - cy;          // lowest confidence first out
    return tsOf(x) - tsOf(y);              // then oldest first out
  });
  const evict = new Set(ranked.slice(0, entries.length - keep).map((e) => String(e.id)));
  const kept = entries.filter((e) => !evict.has(String(e.id)));
  const moved = entries.filter((e) => evict.has(String(e.id)));
  return { kept, moved };
}

// ---- index (#id for fast finding) -------------------------------------------

function snippet(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > SNIPPET_LEN ? s.slice(0, SNIPPET_LEN - 1) + '…' : s;
}

function buildIndex(memDir, roots) {
  const index = { version: INDEX_VERSION, updatedAt: new Date().toISOString(), cap: BANK_CAP, roots: {}, counts: { total: 0, active: 0, archived: 0 }, entries: {} };
  const add = (rootRel, bankFile, e, archivedAt) => {
    const id = String(e.id || contentKey(e));
    const key = `${rootRel || '_owner'}|${bankFile}|${id}`;
    // The canonical entry of a merged cluster lives in the active bank AND in
    // that run's archive. It is one memory, still live: a live row always wins
    // over its archived copy, so --find never reports a live memory as
    // archived and the total counts distinct ids rather than copies.
    const prev = index.entries[key];
    if (prev && !prev.archivedAt) return;
    // One id is one memory: an entry archived in two different runs keeps a
    // single row and is counted once (measured 2026-11-30 — a second run
    // double-counted the archive and reported 576 findable for 574 memories).
    const counted = prev;
    const entry = {
      root: rootRel || '', bank: bankFile.replace(/\.json$/, ''), id,
      key: contentKey(e), type: e.type || null,
      tags: Array.isArray(e.tags) ? e.tags : [],
      ts: e.timestamp || e.bankedAt || null,
      confidence: Number(e.confidence) || 0,
      len: observationOf(e).length,
      snippet: snippet(observationOf(e)),
      archivedAt: archivedAt || null,
    };
    index.entries[key] = entry;
    if (!counted) { index.counts.total++; if (archivedAt) index.counts.archived++; else index.counts.active++; }
    else if (archivedAt && !counted.archivedAt) { index.counts.archived++; index.counts.active--; }
  };
  for (const r of roots) {
    const banks = {};
    for (const f of bankFiles(r.dir)) {
      const list = readBank(path.join(r.dir, f));
      if (list === null) { banks[f.replace(/\.json$/, '')] = null; continue; }
      banks[f.replace(/\.json$/, '')] = list.length;
      for (const e of list) if (e && typeof e === 'object') add(r.rel, f, e, null);
    }
    index.roots[r.rel || '_owner'] = banks;
  }
  // Fold in the archive dir so every preserved original is findable too.
  const archiveRoot = path.join(memDir, 'banks-archive');
  let stamps = [];
  try { stamps = fs.readdirSync(archiveRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { stamps = []; }
  for (const stamp of stamps) {
    for (const rootRel of fs.readdirSync(path.join(archiveRoot, stamp))) {
      const rootDir = path.join(archiveRoot, stamp, rootRel);
      let stat; try { stat = fs.statSync(rootDir); } catch { continue; }
      if (!stat.isDirectory()) continue;
      const rel = rootRel === '_owner' ? '' : rootRel.split(path.sep).join('/');
      for (const f of fs.readdirSync(rootDir).filter((x) => x.endsWith('.json'))) {
        const list = readBank(path.join(rootDir, f));
        if (!Array.isArray(list)) continue;
        for (const e of list) if (e && typeof e === 'object') add(rel, f, e, stamp);
      }
    }
  }
  // scripts/memory-bank-add.cjs archives an entry it evicts at the cap as one
  // JSON line in `banks-archive/<slug>.jsonl` (its own layout, beside the stamp
  // dirs). Those are memories too: index them so --find reaches them by id.
  try {
    for (const f of fs.readdirSync(archiveRoot).filter((x) => x.endsWith('.jsonl'))) {
      const bankFile = `${f.replace(/\.jsonl$/, '')}.json`;
      let body = '';
      try { body = fs.readFileSync(path.join(archiveRoot, f), 'utf8'); } catch { continue; }
      for (const line of body.split('\n')) {
        if (!line.trim()) continue;
        try { const e = JSON.parse(line); if (e && typeof e === 'object') add('', bankFile, e, e.evictedAt || 'cap'); } catch { /* half-written line */ }
      }
    }
  } catch { /* no cap archive yet */ }
  return index;
}

/** True when a bank or an archive is newer than the index (a memory the index
 *  has not seen yet). A missing index is always stale. */
function indexIsStale(memDir) {
  const indexFile = path.join(memDir, 'bank-index.json');
  let idx = 0;
  try { idx = fs.statSync(indexFile).mtimeMs; } catch { return true; }
  const newer = (p) => { try { return fs.statSync(p).mtimeMs > idx; } catch { return false; } };
  for (const r of bankRoots(memDir)) for (const f of bankFiles(r.dir)) if (newer(path.join(r.dir, f))) return true;
  const archiveRoot = path.join(memDir, 'banks-archive');
  try {
    for (const stamp of fs.readdirSync(archiveRoot)) {
      const dir = path.join(archiveRoot, stamp);
      let st; try { st = fs.statSync(dir); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const rootRel of fs.readdirSync(dir)) {
        const rd = path.join(dir, rootRel);
        let rst; try { rst = fs.statSync(rd); } catch { continue; }
        if (!rst.isDirectory()) continue;
        for (const f of fs.readdirSync(rd).filter((x) => x.endsWith('.json'))) if (newer(path.join(rd, f))) return true;
      }
    }
  } catch { /* no archive yet */ }
  try {
    const archiveRoot2 = path.join(memDir, 'banks-archive');
    for (const f of fs.readdirSync(archiveRoot2).filter((x) => x.endsWith('.jsonl'))) {
      if (newer(path.join(archiveRoot2, f))) return true;
    }
  } catch { /* no cap archive yet */ }
  return false;
}

function writeIndex(memDir, index) {
  const file = path.join(memDir, 'bank-index.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

// ---- usage ------------------------------------------------------------------

function usage(msg) {
  if (msg) process.stderr.write(`memory-bank-compact: ${msg}\n`);
  process.stderr.write(
    'usage: memory-bank-compact [--apply | --index | --list | --find <q>] [--json]\n' +
    '       [--keep 300] [--clip-max 0] [--mem-dir DIR]\n' +
    '  default   dry-run: print what --apply would condense/trim, change nothing\n' +
    '  --apply   condense token-identical entries, trim at cap, archive every removed entry, rebuild index\n' +
    '  --index   build/refresh the index only (no bank is modified)\n' +
    '  --list    per-bank counts and % of the 300 cap\n' +
    '  --find q  search the index by #id / tag / bank name / text, print bank + snippet\n'
  );
  process.exit(2);
}

function parseArgs(argv) {
  const out = { keep: BANK_CAP, clipMax: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) usage(`${a} needs a value`); return v; };
    if (a === '--apply') out.apply = true;
    else if (a === '--index') out.index = true;
    else if (a === '--list' || a === '-l') out.list = true;
    else if (a === '--find') out.find = next();
    else if (a === '--keep') out.keep = Math.max(1, parseInt(next(), 10) || BANK_CAP);
    else if (a === '--clip-max') out.clipMax = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === '--mem-dir') out.memDir = next();
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') usage();
    else usage(`unknown argument ${a}`);
  }
  const modes = ['apply', 'index', 'list', 'find'].filter((m) => out[m]);
  if (modes.length > 1) usage(`pick one mode (${modes.join(', ')})`);
  return out;
}

// ---- modes ------------------------------------------------------------------

function listBanks(memDir, asJson) {
  const roots = bankRoots(memDir);
  const rows = [];
  for (const r of roots) {
    for (const f of bankFiles(r.dir)) {
      const list = readBank(path.join(r.dir, f));
      const n = list ? list.length : null;
      rows.push({ root: r.rel || '_owner', bank: f.replace(/\.json$/, ''), entries: n, pct: n === null ? null : Math.round((n / BANK_CAP) * 100) });
    }
  }
  if (asJson) { process.stdout.write(`${JSON.stringify({ dir: memDir, cap: BANK_CAP, banks: rows }, null, 2)}\n`); return 0; }
  for (const r of rows) {
    const n = r.entries === null ? 'ERR' : String(r.entries);
    const pct = r.pct === null ? '   ' : `${String(r.pct).padStart(3)}%`;
    process.stdout.write(`${(r.root.padEnd(16))} ${r.bank.padEnd(28)} ${n.padStart(4)}  ${pct}\n`);
  }
  return 0;
}

function findInIndex(memDir, q, asJson) {
  // Accept the form the operator actually types: `#mem_123` reaches the id,
  // and a bank's own name (`project-facts`) lists that bank's memories.
  const ql = String(q).toLowerCase().replace(/^#/, '').trim();
  if (!ql) { process.stdout.write('no memory matched (empty query)\n'); return 0; }
  const indexFile = path.join(memDir, 'bank-index.json');
  let entries = [];
  if (fs.existsSync(indexFile)) {
    try { const j = JSON.parse(fs.readFileSync(indexFile, 'utf8')); entries = Object.values(j.entries || {}); }
    catch { entries = []; }
  }
  if (!entries.length) {
    // No index yet — scan the live banks directly so a lookup still works.
    const roots = bankRoots(memDir);
    entries = [];
    for (const r of roots) for (const f of bankFiles(r.dir)) {
      const list = readBank(path.join(r.dir, f)) || [];
      for (const e of list) entries.push({ root: r.rel, bank: f.replace(/\.json$/, ''), id: String(e.id || ''), type: e.type || null, tags: e.tags || [], snippet: snippet(observationOf(e)), archivedAt: null });
    }
  }
  const hits = entries.filter((e) =>
    String(e.id).toLowerCase().includes(ql) ||
    (e.snippet || '').toLowerCase().includes(ql) ||
    String(e.bank || '').toLowerCase().includes(ql) ||
    (Array.isArray(e.tags) && e.tags.some((t) => String(t).toLowerCase().includes(ql)))
  );
  if (asJson) { process.stdout.write(`${JSON.stringify({ query: q, hits: hits.length, entries: hits }, null, 2)}\n`); return 0; }
  if (!hits.length) { process.stdout.write(`no memory matched "${q}"\n`); return 0; }
  process.stdout.write(`${hits.length} match(es) for "${q}":\n`);
  for (const e of hits.slice(0, 50)) {
    const where = `${e.root || '_owner'}/${e.bank}`;
    const arch = e.archivedAt ? `  (archived ${e.archivedAt})` : '';
    process.stdout.write(`  #${e.id}  ${where}  [${(e.tags || []).slice(0, 4).join(',')}]${arch}\n    ${e.snippet}\n`);
  }
  return 0;
}

/** Dry-run or apply. Returns a per-bank result and the never-deleted proof. */
function runCompact(memDir, opts) {
  const roots = bankRoots(memDir);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, 'Z');
  const results = [];
  let totalOrig = 0, totalKept = 0, totalArchived = 0, totalMerged = 0, totalTrimmed = 0, totalClipped = 0;

  for (const r of roots) {
    for (const f of bankFiles(r.dir)) {
      const file = path.join(r.dir, f);
      const original = readBank(file);
      if (original === null) { results.push({ root: r.rel, bank: f, error: 'unreadable — skipped, not overwritten' }); continue; }
      const origIds = original.map((e) => String(e.id));

      // 1) condense token-identical entries
      const condensed = condense(original);
      let working = condensed.kept;
      const removed = condensed.archived.slice();

      // 2) clip (opt-in)
      const clippedRes = clipEntries(working, opts.clipMax);
      working = clippedRes.entries;
      for (const o of clippedRes.originals) removed.push(o);

      // 3) trim at cap (archive, never shift-drop)
      const trimRes = trim(working, opts.keep);
      working = trimRes.kept;
      for (const m of trimRes.moved) removed.push(m);

      const row = {
        root: r.rel || '_owner', bank: f.replace(/\.json$/, ''),
        before: original.length, after: working.length,
        merged: condensed.archived.length, clipped: clippedRes.clipped,
        trimmed: trimRes.moved.length, archived: removed.length, changed: removed.length > 0,
      };

      if (opts.apply && removed.length) {
        withLock(file, () => {
          // Re-read inside the lock: a server write may have landed since we planned.
          const now = readBank(file);
          if (now === null) throw new Error(`${f} became unreadable under lock`);
          if (now.length !== original.length) {
            // The bank moved under us — this file must be replanned, not clobbered.
            throw new Error(`${f} changed during planning (${original.length}→${now.length}); rerun`);
          }
          archiveEntries(memDir, stamp, r.rel, f, removed);
          writeAtomic(file, working);
        });
      }
      if (opts.apply) {
        const archivedNow = removed.map((e) => String(e.id));
        const activeNow = working.map((e) => String(e.id));
        const seen = new Set([...archivedNow, ...activeNow]);
        row.accounted = origIds.every((id) => seen.has(id));
        row.lost = origIds.filter((id) => !seen.has(id)).length;
      }

      totalOrig += original.length; totalKept += working.length;
      totalArchived += removed.length; totalMerged += condensed.archived.length;
      totalTrimmed += trimRes.moved.length; totalClipped += clippedRes.clipped;
      results.push(row);
    }
  }

  return { stamp, results, totals: { before: totalOrig, after: totalKept, archived: totalArchived, merged: totalMerged, trimmed: totalTrimmed, clipped: totalClipped } };
}

// ---- main -------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv.slice(2));
  const memDir = memDirFor(args.memDir);
  if (!fs.existsSync(memDir)) usage(`memories dir not found: ${memDir}`);

  if (args.list) return listBanks(memDir, args.json);
  if (args.find !== undefined) return findInIndex(memDir, args.find, args.json);

  if (args.index) {
    const index = buildIndex(memDir, bankRoots(memDir));
    const file = writeIndex(memDir, index);
    if (args.json) { process.stdout.write(`${JSON.stringify({ ok: true, index: file, counts: index.counts }, null, 2)}\n`); return 0; }
    process.stdout.write(`index written · ${file}\n`);
    process.stdout.write(`${index.counts.active} active · ${index.counts.archived} archived · ${index.counts.total} findable by #id / --find\n`);
    return 0;
  }

  const plan = runCompact(memDir, args);
  const verb = args.apply ? 'compacted' : 'would compact (dry-run — nothing written)';

  if (args.json) { process.stdout.write(`${JSON.stringify({ ok: true, mode: args.apply ? 'apply' : 'dry-run', stamp: plan.stamp, ...plan }, null, 2)}\n`); return 0; }

  process.stdout.write(`${verb}\n`);
  for (const r of plan.results) {
    if (r.error) { process.stdout.write(`  ${r.root}/${r.bank}: ${r.error}\n`); continue; }
    const bits = [];
    if (r.merged) bits.push(`${r.merged} merged`);
    if (r.clipped) bits.push(`${r.clipped} clipped`);
    if (r.trimmed) bits.push(`${r.trimmed} trimmed`);
    if (!bits.length) { process.stdout.write(`  ${r.root}/${r.bank.padEnd(26)} ${String(r.before).padStart(4)} → ${String(r.after).padStart(4)}  no change\n`); continue; }
    const proof = args.apply ? (r.accounted ? '  ✓ no memory lost' : `  ✗ ${r.lost} unaccounted`) : '';
    process.stdout.write(`  ${r.root}/${r.bank.padEnd(26)} ${String(r.before).padStart(4)} → ${String(r.after).padStart(4)}  ${bits.join(', ')}${proof}\n`);
  }
  const t = plan.totals;
  process.stdout.write(`total ${t.before} → ${t.after} · archived ${t.archived} (merged ${t.merged}, clipped ${t.clipped}, trimmed ${t.trimmed})\n`);

  if (!args.apply) {
    if (t.archived) process.stdout.write('nothing was written. re-run with --apply to condense and archive (originals are kept).\n');
    else process.stdout.write('banks are already compact — nothing to condense or trim.\n');
    return 0;
  }

  // Refresh the index after a successful apply so #id lookup is current — but
  // only when something actually moved. This runs on a timer on both boxes, and
  // rewriting a 300 kB index every cycle for no reason is pure churn.
  const changed = plan.results.some((r) => r.changed);
  if (changed || indexIsStale(memDir)) {
    const index = buildIndex(memDir, bankRoots(memDir));
    const indexFile = writeIndex(memDir, index);
    process.stdout.write(`archived under ${path.join(memDir, 'banks-archive', plan.stamp)} (full entries, 0600 — nothing deleted)\n`);
    process.stdout.write(`index refreshed · ${indexFile} · ${index.counts.total} findable by #id / --find\n`);
  } else {
    process.stdout.write('banks are already compact — no merge, no clip, no trim; index is current\n');
  }
  const anyLost = plan.results.some((r) => r.accounted === false);
  if (anyLost) { process.stderr.write('memory-bank-compact: a bank reported unaccounted ids — review the archive before trusting it\n'); return 1; }
  return 0;
}

try { process.exitCode = main(); }
catch (err) { process.stderr.write(`memory-bank-compact: ${err.message}\n`); process.exitCode = 1; }
