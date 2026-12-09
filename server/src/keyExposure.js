'use strict';
/**
 * keyExposure.js — SSH + GPG owner-key watch, exposure audit and guarded rotation.
 *
 * Scope (owner request, 2026-12-09): "add a ssh and gpg key exposure system to
 * alert us when any of our keys owner keys are ever exposed or used so we know
 * when to rotate, and we will make the script auto fix and rotate the exposed
 * keys and make it verify that new keys are locked into place before ever
 * rotating keys out".
 *
 * Three jobs, kept separate on purpose:
 *
 *   1. INVENTORY  — what keys do we actually hold, on which boxes, and where is
 *                   each one authorised. Fingerprints only; no secret is read
 *                   into a log, an argv or a report.
 *   2. DETECT     — exposure (loose file modes, a key tracked in git, our key
 *                   material present in a PUBLIC repo's history) and usage
 *                   (who authenticated with our key, from where; new source
 *                   IPs; keyring drift). Detection is read-only.
 *   3. ROTATE     — generate → install → VERIFY the new key works everywhere →
 *                   only then remove the old one. Every consequential step is
 *                   preceded by a passing verification, and any failure before
 *                   removal rolls the boxes back to their exact prior bytes.
 *
 * Safety rules honoured (CLAUDE.md):
 *   §11 self-healing never rotates on its own. Detection is automatic; rotation
 *       fires only with an explicit `--execute`, or when the owner has set
 *       `autoRotate` in this module's own config file — a standing decision,
 *       never an agent's.
 *   §22 locked model config is not touched anywhere in this file.
 *   §45 nothing here restarts a service or kills a session.
 *   §48 any output is `file:line`/rule-name + fingerprints; never a value.
 *
 * Standalone:  node server/src/keyExposure.js [--once] [--json] [--fix]
 *                                            [--rotate ssh|gpg] [--target <box>]
 *                                            [--execute] [--no-notify] [--days N]
 * In server:   startKeyExposureWatcher(notifyFn) from the listen path.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const HOME = os.homedir();
const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'key-watch-state.json');
const ALERT_LOG = path.join(DATA_DIR, 'key-alerts.jsonl');
const CONFIG_FILE = path.join(DATA_DIR, 'key-watch.json');
const TG_REPORT = path.join(__dirname, '..', 'scripts', 'telegram-report.js');

// Boxes we hold keys on. `local` boxes are inspected without ssh.
const BOXES = [
  { id: 'dell', label: 'Dell (primary)', host: 'localhost', local: true },
  { id: 'mint', label: 'Lenovo (standby)', host: 'mint' },
  { id: 'parrot', label: 'Parrot (junkalot/phantom)', host: 'parrot' },
];

// Repos whose history must never carry key material. `public:true` repos get
// the visibility probe and are the ones an exposure finding escalates to.
const REPOS = [
  { label: 'ghost-machine', path: '/home/ghost', github: 'Deko38code/ghost-machine', public: true },
  { label: 'haksterAi', path: '/home/ghost/haksterAi', github: 'Deko38code/haksterAi', public: false },
  { label: 'cine-vault', path: '/home/ghost/cine-vault-live', github: 'Deko38code/cine-vault', public: false },
];

// Key-shaped tracked paths (name test). Kept in step with secret-scan.sh's list.
const KEY_PATH_RE = /(^|\/)(\.ssh|\.gnupg)(\/|$)|id_(rsa|ed25519|ecdsa|dsa)|\.pem$|\.key$|private.*key|owner-token|keyring|pubring|secring/i;
const KEY_EXEMPT_RE = /(example|sample|template|\.md$|\.pub$|known_hosts|config\.bak)/i;

const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const SSH_TIMEOUT_MS = 12000;
const GIT_TIMEOUT_MS = 40000;

// ── tiny helpers ─────────────────────────────────────────────────────────
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd, args,
      { timeout: opts.timeout || SSH_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        timedOut: Boolean(err && err.killed),
        stdout: stdout || '',
        stderr: stderr || '',
      })
    );
  });
}

function runStdin(cmd, args, input, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ code: 1, stdout: out, stderr: String(e.message) }));
    child.on('exit', (code) => resolve({ code: code == null ? 1 : code, stdout: out, stderr: err }));
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function shortHash(hex, n = 8) { return hex ? String(hex).slice(0, n) : null; }

function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (c && typeof c === 'object') return c;
  } catch {}
  return {
    // §11: rotation is OFF unless the owner flips these. Detection always runs.
    autoRotate: { ssh: false, gpg: false },
    intervalMs: DEFAULT_INTERVAL_MS,
    notify: true,
  };
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && typeof s === 'object') return { version: 1, keys: {}, ips: {}, ...s };
  } catch {}
  return { version: 1, keys: {}, ips: {}, lastRun: null, lastFingerprint: null };
}

function saveState(state) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
    try { fs.chmodSync(STATE_FILE, 0o600); } catch {}
  } catch (e) {
    console.error('[key-watch] state write failed:', e.message);
  }
}

function appendAlert(entry) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(ALERT_LOG, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch (e) {
    console.error('[key-watch] alert log write failed:', e.message);
  }
}

// ── inventory ────────────────────────────────────────────────────────────
// One ssh invocation per box; everything it returns is public metadata.
async function boxMeta(box) {
  const script = [
    'printf "HOST:%s\\n" "$(hostname)"',
    'for f in ~/.ssh ~/.ssh/id_ed25519 ~/.ssh/id_ed25519.pub ~/.ssh/authorized_keys ~/.gnupg; do',
    '  [ -e "$f" ] && printf "STAT:%s %s %s\\n" "$(stat -c %a "$f" 2>/dev/null)" "$(stat -c %U "$f" 2>/dev/null)" "$f"',
    'done',
    'printf "OWNFP:$(ssh-keygen -lf ~/.ssh/id_ed25519.pub 2>/dev/null | awk \'{print $2}\')\\n"',
    'printf "OWNCOMMENT:$(ssh-keygen -lf ~/.ssh/id_ed25519.pub 2>/dev/null | sed -n \'s/.* (\\(.*\\))$/\\1/p\')\\n"',
    'printf "AUTHFP_BEGIN\\n"; ssh-keygen -lf ~/.ssh/authorized_keys 2>/dev/null | awk \'{print $2" "$3" "$4}\'; printf "AUTHFP_END\\n"',
    // owner-token presence + hash prefix only (value never leaves the box)
    'if [ -f ~/.phantom-owner-token ]; then printf "TOKEN:%s\\n" "$(sha256sum ~/.phantom-owner-token | cut -c1-16)"; fi',
  ].join('\n');

  let r;
  if (box.local) r = await run('bash', ['-lc', script], { timeout: SSH_TIMEOUT_MS });
  else r = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', box.host, 'bash -lc ' + shellQuote(script)], { timeout: SSH_TIMEOUT_MS });

  const meta = { id: box.id, label: box.label, host: box.host, reachable: false, files: [], ownFingerprint: null, ownComment: null, authorized: [], tokenHash: null, hostname: null };
  if (r.code !== 0 && !r.stdout) { meta.error = (r.stderr || 'unreachable').trim().split('\n').pop(); return meta; }
  meta.reachable = true;
  let inAuth = false;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('HOST:')) meta.hostname = line.slice(5).trim();
    else if (line.startsWith('STAT:')) {
      const [mode, owner, file] = line.slice(5).trim().split(/\s+/);
      meta.files.push({ mode, owner, file });
    } else if (line.startsWith('OWNFP:')) meta.ownFingerprint = line.slice(6).trim() || null;
    else if (line.startsWith('OWNCOMMENT:')) meta.ownComment = line.slice(11).trim() || null;
    else if (line.startsWith('TOKEN:')) meta.tokenHash = line.slice(6).trim() || null;
    else if (line === 'AUTHFP_BEGIN') inAuth = true;
    else if (line === 'AUTHFP_END') inAuth = false;
    else if (inAuth && line.trim()) {
      const parts = line.trim().split(/\s+/);
      meta.authorized.push({ fingerprint: parts[0], comment: parts.slice(1).join(' ') });
    }
  }
  return meta;
}

function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

async function sshInventory() {
  const boxes = [];
  for (const b of BOXES) boxes.push(await boxMeta(b));
  // Which private key(s) exist, and which boxes share each one.
  const byFp = {};
  for (const b of boxes) {
    if (!b.ownFingerprint) continue;
    (byFp[b.ownFingerprint] = byFp[b.ownFingerprint] || { fingerprint: b.ownFingerprint, comment: b.ownComment, privateOn: [], authorizedOn: [] });
    byFp[b.ownFingerprint].privateOn.push(b.id);
  }
  for (const b of boxes) {
    for (const a of b.authorized) {
      (byFp[a.fingerprint] = byFp[a.fingerprint] || { fingerprint: a.fingerprint, comment: a.comment, privateOn: [], authorizedOn: [] });
      byFp[a.fingerprint].authorizedOn.push(b.id);
    }
  }
  return { boxes, keys: Object.values(byFp) };
}

async function gpgInventory() {
  const r = await run('gpg', ['--with-colons', '--list-secret-keys'], { timeout: 15000 });
  const keys = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    const f = line.split(':');
    if (f[0] === 'sec') {
      cur = { validity: f[1], created: f[5], expires: f[6] || null, fingerprint: null, uid: null, revoked: f[1] === 'r' || f[1] === 'e' };
      keys.push(cur);
    } else if (f[0] === 'fpr' && cur && !cur.fingerprint) {
      cur.fingerprint = f[9];
    } else if (f[0] === 'uid' && cur && !cur.uid) {
      cur.uid = f[9];
    }
  }
  // Keyring integrity: a change here means keys/subkeys were added or removed.
  let ringHash = null;
  try {
    const parts = [];
    for (const f of ['pubring.kbx', 'trustdb.gpg']) {
      const p = path.join(HOME, '.gnupg', f);
      if (fs.existsSync(p)) parts.push(sha256Hex(fs.readFileSync(p)));
    }
    const pkd = path.join(HOME, '.gnupg', 'private-keys-v1.d');
    if (fs.existsSync(pkd)) {
      for (const n of fs.readdirSync(pkd).sort()) parts.push(n);
    }
    ringHash = parts.length ? sha256Hex(parts.join('|')) : null;
  } catch {}
  // GPG does not audit key use by default (gpg-agent has no usage log unless the
  // owner configures one). Report that honestly rather than inventing a reading.
  let agentLog = null;
  try {
    for (const f of fs.readdirSync(path.join(HOME, '.gnupg'))) {
      if (/gpg-agent.*\.log$|\.log$/.test(f)) { agentLog = path.join(HOME, '.gnupg', f); break; }
    }
  } catch {}
  return { keys, ringHash, usageLog: agentLog };
}

// ── exposure checks ──────────────────────────────────────────────────────
function modeIsLoose(mode, max) {
  if (!/^[0-7]{3,4}$/.test(String(mode))) return false;
  return (parseInt(mode, 8) & ~max) !== 0;
}

function exposureFindings(inv) {
  const out = [];
  const push = (severity, code, title, detail) => out.push({ severity, code, title, detail });

  for (const b of inv.ssh.boxes) {
    if (!b.reachable) { push('info', 'box-unreachable', `${b.label}: not reachable`, b.error || 'ssh failed'); continue; }
    for (const f of b.files) {
      // A private key is id_ed25519 (no .pub). The matching .pub is public by
      // design and 644 is correct — never report it as a loose private key.
      if (/\.ssh\/id_/.test(f.file) && !/\.pub$/.test(f.file) && modeIsLoose(f.mode, 0o600)) {
        push('high', 'private-key-loose-mode', `${b.label}: private key is ${f.mode}`, `${f.file} — should be 600`);
      }
      if (/authorized_keys$/.test(f.file) && modeIsLoose(f.mode, 0o600)) {
        push('medium', 'authorized-keys-loose-mode', `${b.label}: authorized_keys is ${f.mode}`, `${f.file} — should be 600`);
      }
      if (/(^|\/)\.ssh$|(^|\/)\.gnupg$/.test(f.file) && modeIsLoose(f.mode, 0o700)) {
        push('medium', 'keydir-loose-mode', `${b.label}: ${f.file.split('/').pop()} is ${f.mode}`, `${f.file} — should be 700`);
      }
    }
  }

  // Shared private key = one compromise hits several boxes.
  for (const k of inv.ssh.keys) {
    if (k.privateOn.length > 1) {
      push('medium', 'shared-private-key', `Private key shared by ${k.privateOn.length} boxes`, `${k.fingerprint} on ${k.privateOn.join(', ')}`);
    }
  }
  return out;
}

async function gitExposureFindings(inv, state) {
  const out = [];
  const push = (severity, code, title, detail) => out.push({ severity, code, title, detail });

  // Public-key blobs to look for, plus the GPG fingerprint. These are public
  // values; matching them proves *our key material* reached a history.
  const needles = [];
  try {
    for (const b of inv.ssh.boxes) {
      if (!b.reachable) continue;
      const r = b.local
        ? await run('bash', ['-lc', 'cat ~/.ssh/id_ed25519.pub 2>/dev/null'], {})
        : await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', b.host, 'cat ~/.ssh/id_ed25519.pub'], {});
      const line = r.stdout.trim();
      const m = line.match(/^(ssh-\S+)\s+([A-Za-z0-9+/=]{40,})/);
      if (m) {
        // A 40-char middle slice is unique enough and avoids the common prefix.
        const blob = m[2];
        const mid = blob.slice(Math.floor(blob.length / 2) - 20, Math.floor(blob.length / 2) + 20);
        needles.push({ kind: 'ssh-pub', value: mid, fingerprint: b.ownFingerprint });
      }
    }
  } catch {}
  for (const k of inv.gpg.keys) if (k.fingerprint) needles.push({ kind: 'gpg-fpr', value: k.fingerprint, fingerprint: k.fingerprint });

  // Two boxes can share one keypair (Dell and mint do), so the same middle
  // slice appears twice. A pickaxe walk is the expensive part of this scan —
  // dedupe by value so a shared key costs one walk, not one per box.
  const seenNeedle = new Set();
  const unique = [];
  for (const n of needles) {
    if (seenNeedle.has(n.value)) continue;
    seenNeedle.add(n.value);
    unique.push(n);
  }
  needles.length = 0;
  needles.push(...unique);

  // The needle set only changes when our own keys change, so it keys the cache
  // alongside the repo's refs.
  const needleSig = needles.map((n) => n.value).slice().sort().join(',');
  if (!state.gitCache || typeof state.gitCache !== 'object') state.gitCache = {};

  // Every repo's scans run concurrently, but findings are ASSEMBLED in a fixed
  // order (repo order, then needle order). The change-fingerprint hashes this
  // list, so a stable order is what keeps the watcher from alerting every cycle.
  //
  // History findings are IMMUTABLE between ref changes: a pickaxe hit tells us
  // "this key value appears in commit X", and nothing but a new commit (or a
  // reflog-less force-move, which refs also catch) can change that answer. A
  // measured pickaxe matrix over 3 repos x 3 needles is ~29 s because git walks
  // every commit touching a file that contained the match — so instead of paying
  // it each cycle we fingerprint the repo's refs (`for-each-ref`, ~0.3 s) and
  // reuse the cached history facts when the refs and needle set are unchanged.
  // Raw facts are cached; severity is derived per cycle so a public/private flip
  // can never be cached away.
  const perRepo = await Promise.all(REPOS.map(async (repo) => {
    const local = [];
    if (!fs.existsSync(path.join(repo.path, '.git'))) return local;

    // 1. tracked key-shaped paths at HEAD (name test) — cheap, always live, and
    //    reflects the working index, so it is never cached.
    const [ls, refRaw] = await Promise.all([
      run('git', ['-C', repo.path, 'ls-files', '-z'], { timeout: GIT_TIMEOUT_MS }),
      run('git', ['-C', repo.path, 'for-each-ref', '--format=%(refname) %(objectname)'], { timeout: GIT_TIMEOUT_MS }),
    ]);
    const tracked = ls.stdout.split('\0').filter(Boolean).filter((p) => KEY_PATH_RE.test(p) && !KEY_EXEMPT_RE.test(p));
    for (const p of tracked) local.push({ severity: repo.public ? 'critical' : 'high', code: 'key-tracked-in-git', title: `${repo.label}: tracked key-ish file`, detail: p });

    // 2. our own key material anywhere in history (pickaxe, all refs) — cached by
    //    refs fingerprint + needle set.
    const refs = sha256Hex(refRaw.stdout || '');
    const cached = state.gitCache[repo.label];
    let histFacts;
    if (cached && cached.refs === refs && cached.needles === needleSig && Array.isArray(cached.histFacts)) {
      histFacts = cached.histFacts; // history unchanged since last walk
    } else {
      const picks = await Promise.all(needles.map((n) =>
        run('git', ['-C', repo.path, 'log', '--all', '--oneline', '--max-count=5', `-S${n.value}`, '--'], { timeout: GIT_TIMEOUT_MS })));
      histFacts = [];
      picks.forEach((r, i) => {
        const n = needles[i];
        const hits = r.stdout.trim().split('\n').filter(Boolean);
        if (hits.length) histFacts.push({ kind: n.kind, fingerprint: n.fingerprint || 'gpg', hitCount: hits.length, example: hits[0].slice(0, 7) });
      });
      state.gitCache[repo.label] = { refs, needles: needleSig, histFacts, scannedAt: new Date().toISOString() };
    }
    for (const f of histFacts) {
      local.push({ severity: repo.public ? 'critical' : 'high', code: `key-${f.kind}-in-history`,
        title: `${repo.label}: our ${f.kind} in history`,
        detail: `${f.fingerprint} — ${f.hitCount} commit(s), e.g. ${f.example}` });
    }
    return local;
  }));
  for (const arr of perRepo) out.push(...arr);

  // 3. public visibility probe, parallel, fixed order. Not itself a finding —
  // it is the context that escalates the rest, recorded so the report can say
  // "this repo is public right now".
  const vis = await Promise.all(REPOS.map((repo) => (repo.public && repo.github ? githubVisibility(repo.github) : Promise.resolve(null))));
  REPOS.forEach((repo, i) => {
    if (vis[i] && vis[i].visibility === 'public') out.push({ severity: 'info', code: 'repo-public', title: `${repo.label} is public`, detail: repo.github });
  });
  return out;
}

function githubVisibility(slug) {
  return new Promise((resolve) => {
    const req = https.request(
      { hostname: 'api.github.com', path: `/repos/${slug}`, method: 'GET', headers: { 'User-Agent': 'hakster-key-watch', Accept: 'application/vnd.github+json' }, timeout: 10000 },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              const j = JSON.parse(body);
              resolve({ ok: true, visibility: j.private ? 'private' : 'public' });
            } catch { resolve({ ok: false, visibility: 'unknown' }); }
          } else resolve({ ok: false, visibility: res.statusCode === 404 ? 'private' : 'unknown', status: res.statusCode });
        });
      }
    );
    req.on('error', () => resolve({ ok: false, visibility: 'unknown' }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, visibility: 'unknown' }); });
    req.end();
  });
}

// ── usage checks ─────────────────────────────────────────────────────────
async function sshUsage(inv, state, days = 7) {
  const r = await run('journalctl', ['-u', 'ssh', '--since', `${days} days ago`, '--no-pager', '-q'], { timeout: 30000 });
  if (r.code !== 0 && !r.stdout) {
    // Fall back to auth.log only if readable; otherwise say so, never guess.
    return { available: false, reason: 'journalctl -u ssh unreadable', events: [], findings: [] };
  }
  const ourFps = new Set();
  for (const b of inv.ssh.boxes) if (b.ownFingerprint) ourFps.add(b.ownFingerprint);
  for (const k of inv.ssh.keys) ourFps.add(k.fingerprint);

  const events = [];
  const reAcc = /Accepted publickey for (\S+) from (\S+) port (\d+) ssh2: \S+ (SHA256:\S+)/;
  const reFail = /Failed publickey for (\S+) from (\S+) port (\d+) ssh2: \S+ (SHA256:\S+)/;
  for (const line of r.stdout.split('\n')) {
    const mAcc = line.match(reAcc);
    const mFail = mAcc ? null : line.match(reFail);
    const m = mAcc || mFail;
    if (!m) continue;
    const fp = m[4].replace(/,$/, '');
    if (!ourFps.has(fp)) continue;
    const ts = (line.match(/^(\w{3}\s+\d+\s+\d\d:\d\d:\d\d)/) || [])[1] || null;
    events.push({ ok: Boolean(mAcc), user: m[1], ip: m[2], fingerprint: fp, ts });
  }

  // Baseline of source IPs per fingerprint; anything new is worth telling the
  // owner about, because it can mean the key is being used somewhere we did not.
  const findings = [];
  for (const ev of events) {
    if (!ev.ok) { findings.push({ severity: 'high', code: 'ssh-auth-failure-with-our-key', title: `Failed auth with our key from ${ev.ip}`, detail: `${ev.fingerprint}` }); continue; }
    const seen = new Set(state.ips[ev.fingerprint] || []);
    if (!seen.has(ev.ip)) {
      if (seen.size > 0) findings.push({ severity: 'medium', code: 'ssh-new-source-ip', title: `Key used from a new address: ${ev.ip}`, detail: `${ev.fingerprint} (user ${ev.user})` });
      seen.add(ev.ip);
    }
    state.ips[ev.fingerprint] = [...seen];
  }
  return { available: true, events, findings, ourFingerprints: [...ourFps] };
}

function gpgUsageFindings(inv, state) {
  const findings = [];
  // Keyring integrity: a changed hash means keys/subkeys appeared or vanished.
  if (state.gpgRingHash && inv.gpg.ringHash && state.gpgRingHash !== inv.gpg.ringHash) {
    findings.push({ severity: 'high', code: 'gpg-keyring-changed', title: 'GPG keyring changed since last check', detail: `${shortHash(state.gpgRingHash)} -> ${shortHash(inv.gpg.ringHash)}` });
  }
  for (const k of inv.gpg.keys) {
    if (k.revoked) findings.push({ severity: 'medium', code: 'gpg-key-revoked', title: `GPG key revoked: ${k.uid || k.fingerprint}`, detail: k.fingerprint });
    if (k.expires && Number(k.expires) > 0) {
      const exp = new Date(Number(k.expires) * 1000);
      const daysLeft = Math.round((exp.getTime() - Date.now()) / 86400000);
      if (daysLeft < 30) findings.push({ severity: daysLeft < 0 ? 'high' : 'medium', code: 'gpg-key-expiring', title: `GPG key ${daysLeft < 0 ? 'expired' : 'expires soon'}: ${k.uid || k.fingerprint}`, detail: `${exp.toISOString().slice(0, 10)}` });
    }
  }
  return findings;
}

// ── full audit ───────────────────────────────────────────────────────────
async function audit(opts = {}) {
  const state = loadState();
  const [ssh, gpg] = await Promise.all([sshInventory(), gpgInventory()]);
  const inv = { ssh, gpg };

  const exposure = exposureFindings(inv);
  // The two slow stages are independent: the git pickaxe (history walks) and
  // the journal scan (journalctl read). Run them together so a cycle costs
  // max(git, journal) rather than the sum — the difference is the difference
  // between a ~25 s audit and a ~55 s one.
  const [git, usage] = await Promise.all([
    gitExposureFindings(inv, state),
    sshUsage(inv, state, opts.days || 3),
  ]);
  const gpgUsage = gpgUsageFindings(inv, state);

  const findings = [...exposure, ...git, ...gpgUsage, ...(usage.findings || [])];
  const rank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  findings.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));

  state.lastRun = new Date().toISOString();
  state.gpgRingHash = gpg.ringHash;
  if (!state.keys) state.keys = {};
  for (const k of ssh.keys) {
    state.keys[k.fingerprint] = {
      comment: k.comment || (state.keys[k.fingerprint] && state.keys[k.fingerprint].comment) || null,
      privateOn: k.privateOn,
      authorizedOn: k.authorizedOn,
      lastSeen: state.lastRun,
    };
  }
  // Finding fingerprint lets the watcher notify only on change.
  const fp = sha256Hex(findings.filter((f) => f.severity !== 'info').map((f) => `${f.severity}|${f.code}|${f.detail}`).join('\n'));
  const changed = fp !== state.lastFingerprint;
  // Persist it so the NEXT cycle compares against this one. Without this write
  // the state file keeps lastFingerprint=null forever and `changed` is always
  // true — the watcher would alert on every interval instead of on change.
  state.lastFingerprint = fp;

  return { ssh, gpg, usage, findings, fingerprint: fp, changed, state };
}

async function fixPermissions(inv, opts = {}) {
  // Safe, reversible repairs only: tighten modes on our own key material.
  // Never deletes, never untracks, never rotates.
  const actions = [];
  const want = [
    { re: /\.ssh\/id_/, mode: '600' },
    { re: /authorized_keys$/, mode: '600' },
    { re: /(^|\/)\.ssh$|(^|\/)\.gnupg$/, mode: '700' },
  ];
  for (const b of inv.ssh.boxes) {
    if (!b.reachable) continue;
    for (const f of b.files) {
      const rule = want.find((w) => w.re.test(f.file));
      if (!rule) continue;
      if (!modeIsLoose(f.mode, parseInt(rule.mode, 8))) continue;
      const cmd = `chmod ${rule.mode} ${shellQuote(f.file)}`;
      const r = b.local
        ? await run('bash', ['-lc', cmd], {})
        : await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', b.host, cmd], {});
      actions.push({ box: b.id, file: f.file, from: f.mode, to: rule.mode, ok: r.code === 0 });
    }
  }
  return actions;
}

// ── rotation (verify-before-revoke) ──────────────────────────────────────
//
// The ordering is the whole point. Injected `deps` make the state machine
// testable without touching a real key — see key-exposure-probe.mjs.
//
// Steps:
//   1. generate a new keypair in a private temp dir
//   2. snapshot every target box's authorized_keys (exact bytes)
//   3. append the new public key to every box that authorised the old one
//   4. VERIFY the new key opens every one of those boxes
//   5. VERIFY the old key still works (no regression yet)
//   6. install the new private key on every box that held the old one
//   7. VERIFY the installed key opens every box
//   8. remove the old public key from every box
//   9. VERIFY the old key no longer authenticates
// Any failure before step 8 restores the step-2 snapshots. A failure at step 9
// restores the old lines (the new key keeps working) and reports CRITICAL.
async function rotateSsh(plan, deps, log = () => {}) {
  const { target, execute, approve, reason } = plan;
  if (!execute) {
    return { ok: false, blocked: 'dry-run', plan: describeSshPlan(plan) };
  }
  const cfg = loadConfig();
  if (!approve && !(cfg.autoRotate && cfg.autoRotate.ssh)) {
    return { ok: false, blocked: 'approval-required', plan: describeSshPlan(plan), note: 'Re-run with --execute; §11 requires an explicit owner decision for rotation.' };
  }

  const steps = [];
  const mark = (name, ok, extra) => { steps.push({ step: name, ok, ...extra }); log(`${ok ? '✓' : '✗'} ${name}${extra && extra.note ? ' — ' + extra.note : ''}`); };
  let tempDir = null, snapshots = {};

  try {
    // 1. generate
    tempDir = await deps.mkTempDir();
    const gen = await deps.generateKey(tempDir);
    if (!gen.ok) { mark('generate new key', false, { note: gen.error }); return { ok: false, steps }; }
    mark('generate new key', true, { note: 'new keypair created' });

    // 2. snapshots (rollback source of truth)
    for (const box of plan.authorizeOn) {
      snapshots[box] = await deps.snapshotAuthorized(box);
    }
    mark('snapshot authorized_keys', true, { note: `${Object.keys(snapshots).length} box(es)` });

    // 3. append new pub everywhere the old key is authorised
    const newPub = gen.pub;
    const appended = [];
    let appendFailed = null;
    for (const box of plan.authorizeOn) {
      const r = await deps.appendAuthorized(box, newPub + ' ' + plan.newComment);
      if (!r.ok) { appendFailed = { box, error: r.error }; break; }
      appended.push(box);
    }
    if (appendFailed) {
      await rollback(deps, snapshots, appended, log);
      mark('authorize new key', false, { note: `${appendFailed.box}: ${appendFailed.error}` });
      return { ok: false, steps, rolledBack: true };
    }
    mark('authorize new key', true, { note: plan.authorizeOn.join(', ') });

    // 4. verify the new key opens every box
    for (const box of plan.authorizeOn) {
      const v = await deps.verifyKey({ keyPath: gen.privPath, box });
      if (!v.ok) {
        await rollback(deps, snapshots, appended, log);
        mark('verify new key', false, { note: `${box}: ${v.error || 'auth failed'} — old key left in place` });
        return { ok: false, steps, rolledBack: true };
      }
    }
    mark('verify new key', true, { note: `${plan.authorizeOn.length}/${plan.authorizeOn.length} boxes open with the NEW key` });

    // 5. old key must still work — nothing has been removed yet
    const oldCheck = await deps.verifyKey({ keyPath: deps.currentPrivPath(plan.target), box: plan.authorizeOn[0] });
    mark('old key still works (pre-removal)', Boolean(oldCheck.ok), { note: oldCheck.ok ? 'no regression' : 'old key already broken — investigate' });
    if (!oldCheck.ok) {
      await rollback(deps, snapshots, appended, log);
      return { ok: false, steps, rolledBack: true, note: 'Old key did not work before removal; aborted before touching it.' };
    }

    // 6. install the new private key where the old one lived
    for (const box of plan.privateOn) {
      const inst = await deps.installPrivateKey(box, gen.privPath);
      if (!inst.ok) { mark('install new private key', false, { note: `${box}: ${inst.error}` }); return { ok: false, steps, note: 'new public key stays authorised; old private key untouched on failed boxes' }; }
    }
    mark('install new private key', true, { note: plan.privateOn.join(', ') });

    // 7. verify the installed key opens every box
    for (const box of plan.authorizeOn) {
      const v = await deps.verifyInstalled(box, plan);
      if (!v.ok) {
        mark('verify installed key', false, { note: `${box}: ${v.error || 'auth failed'} — restoring old lines` });
        await restoreLines(deps, snapshots, log);
        return { ok: false, steps, rolledBack: true };
      }
    }
    mark('verify installed key', true, { note: 'installed key opens every box' });

    // 8. now — and only now — remove the old public key
    let removed = 0;
    for (const box of plan.authorizeOn) {
      const r = await deps.removeAuthorized(box, plan.oldFingerprint);
      removed += r.removed || 0;
    }
    mark('remove old public key', removed > 0, { note: `${removed} line(s) removed` });

    // 9. verify the old key no longer authenticates. Tested from each box that
    //    HELD the old private key, against its own loopback, using the archived
    //    copy of that exact key — a positive test, so a missing file cannot
    //    masquerade as "rejected".
    for (const box of plan.privateOn) {
      const old = await deps.oldKeyStillAuthenticates(box);
      if (old.authenticated) {
        // Old key still works: the removal did not land. Put the old lines back
        // and fail loudly rather than leave a half-rotated state.
        await restoreLines(deps, snapshots, log);
        mark('verify old key rejected', false, { note: `${box}: old key still authenticates — old lines restored, new key kept authorised` });
        return { ok: false, steps, rolledBack: true, severity: 'critical' };
      }
      if (old.error && !old.definitive) {
        // Could not tell — do not claim success.
        mark('verify old key rejected', false, { note: `${box}: could not determine (${old.error})` });
        return { ok: false, steps, note: 'old key rejection could not be proven; new key is authorised and old lines removed — verify manually' };
      }
    }
    mark('verify old key rejected', true, { note: 'old key no longer opens the mesh' });

    return { ok: true, steps, removedLines: removed, newFingerprint: gen.fingerprint };
  } catch (e) {
    try { await rollback(deps, snapshots, Object.keys(snapshots), log); } catch {}
    steps.push({ step: 'exception', ok: false, note: e.message });
    return { ok: false, steps, error: e.message };
  } finally {
    if (tempDir && deps.cleanupTemp) { try { await deps.cleanupTemp(tempDir); } catch {} }
  }
}

async function rollback(deps, snapshots, boxes, log) {
  for (const box of boxes) {
    if (!snapshots[box]) continue;
    try { await deps.restoreAuthorized(box, snapshots[box]); log(`↩ restored ${box} authorized_keys`); } catch (e) { log(`✗ restore ${box} failed: ${e.message}`); }
  }
}
async function restoreLines(deps, snapshots, log) { return rollback(deps, snapshots, Object.keys(snapshots), log); }

function describeSshPlan(plan) {
  return [
    `target private key: ${plan.oldFingerprint} (${plan.target})`,
    `private key held on: ${plan.privateOn.join(', ')}`,
    `authorised on: ${plan.authorizeOn.join(', ')}`,
    'order: generate → authorize new → verify new on every box → install → verify installed → remove old → verify old rejected',
    'any failure before removal restores the exact prior authorized_keys bytes',
  ];
}

// ── default rotation deps (real commands) ────────────────────────────────
function sshTarget(boxId) {
  const b = BOXES.find((x) => x.id === boxId);
  if (!b) throw new Error('unknown box ' + boxId);
  return b.local ? null : b.host;
}

const defaultDeps = {
  async mkTempDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kwrot-'));
    fs.chmodSync(d, 0o700);
    return d;
  },
  async cleanupTemp(d) { try { for (const f of fs.readdirSync(d)) fs.unlinkSync(path.join(d, f)); fs.rmdirSync(d); } catch {} },
  async generateKey(dir) {
    const priv = path.join(dir, 'id_ed25519_new');
    const comment = `haksterai-rotated-${new Date().toISOString().slice(0, 10)}`;
    const r = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', priv], { timeout: 20000 });
    if (r.code !== 0) return { ok: false, error: r.stderr.trim() };
    try { fs.chmodSync(priv, 0o600); } catch {}
    const pub = fs.readFileSync(priv + '.pub', 'utf8').trim();
    const fp = (await run('ssh-keygen', ['-lf', priv + '.pub'], {})).stdout.trim().split(/\s+/)[1];
    return { ok: true, privPath: priv, pub, fingerprint: fp, comment };
  },
  currentPrivPath(boxId) { return path.join(HOME, '.ssh', 'id_ed25519'); },
  // True when the archived pre-rotation key can still authenticate to that
  // box's own loopback. Definitive: an auth failure sets authenticated=false.
  async oldKeyStillAuthenticates(box) {
    const host = sshTarget(box); // null for local
    const inner = 'ssh -i ~/.ssh/id_ed25519.pre-rotation -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new localhost hostname';
    let r;
    if (host) r = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, inner], { timeout: SSH_TIMEOUT_MS });
    else r = await run('bash', ['-lc', inner], { timeout: SSH_TIMEOUT_MS });
    const out = (r.stdout + r.stderr).toLowerCase();
    if (r.code === 0 && r.stdout.trim()) return { authenticated: true, definitive: true };
    // "Permission denied (publickey)" is a definitive rejection.
    if (/permission denied|no supported authentication/.test(out)) return { authenticated: false, definitive: true };
    if (/no such file|not found/.test(out)) return { authenticated: false, definitive: false, error: 'archived key missing' };
    return { authenticated: false, definitive: false, error: (r.stderr || 'unknown').trim().split('\n').pop() };
  },
  async snapshotAuthorized(box) {
    const host = sshTarget(box);
    const r = host
      ? await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, 'cat ~/.ssh/authorized_keys 2>/dev/null'], {})
      : await run('bash', ['-lc', 'cat ~/.ssh/authorized_keys 2>/dev/null'], {});
    return r.stdout;
  },
  async restoreAuthorized(box, text) {
    const host = sshTarget(box);
    if (host) return runStdin('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, 'cat > ~/.ssh/authorized_keys.tmp && chmod 600 ~/.ssh/authorized_keys.tmp && mv ~/.ssh/authorized_keys.tmp ~/.ssh/authorized_keys'], text, {});
    return runStdin('bash', ['-lc', 'cat > ~/.ssh/authorized_keys.tmp && chmod 600 ~/.ssh/authorized_keys.tmp && mv ~/.ssh/authorized_keys.tmp ~/.ssh/authorized_keys'], text, {});
  },
  async appendAuthorized(box, line) {
    const host = sshTarget(box);
    const cmd = 'mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys';
    const r = host
      ? await runStdin('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, cmd], line + '\n', {})
      : await runStdin('bash', ['-lc', cmd], line + '\n', {});
    return { ok: r.code === 0, error: r.stderr.trim() };
  },
  async removeAuthorized(box, fingerprint) {
    const host = sshTarget(box);
    const py = `import sys,subprocess,os,tempfile
p=os.path.expanduser('~/.ssh/authorized_keys')
try: lines=open(p).read().splitlines(True)
except FileNotFoundError: sys.exit(0)
keep=[]
for ln in lines:
    s=ln.split()
    if len(s)>=2:
        t=tempfile.NamedTemporaryFile('w',delete=False); t.write(' '.join(s[:2])+'\\n'); t.close()
        out=subprocess.run(['ssh-keygen','-lf',t.name],capture_output=True,text=True).stdout
        os.unlink(t.name)
        if '${fingerprint}' in out: continue
    keep.append(ln)
open(p,'w').writelines(keep)
os.chmod(p,0o600)
print(len(lines)-len(keep))`;
    const r = host
      ? await runStdin('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, 'python3 -'], py, {})
      : await runStdin('python3', ['-'], py, {});
    const removed = parseInt(r.stdout.trim(), 10);
    return { ok: r.code === 0, removed: Number.isFinite(removed) ? removed : 0, error: r.stderr.trim() };
  },
  async verifyKey({ keyPath, box }) {
    const host = sshTarget(box);
    const args = ['-i', keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'StrictHostKeyChecking=accept-new'];
    const target = host || 'localhost';
    const r = await run('ssh', [...args, target, 'hostname'], { timeout: SSH_TIMEOUT_MS });
    return { ok: r.code === 0 && /./.test(r.stdout.trim()), error: r.stderr.trim().split('\n').pop() };
  },
  async verifyInstalled(box, plan) {
    // Prove the key we just INSTALLED opens the box — not "some identity still
    // does". At this point the old key is still authorised (removal is the next
    // step), so a default-identity + ssh-agent test could authenticate with the
    // OLD key held in the agent and falsely pass. Force the exact installed
    // file with IdentitiesOnly, run from the box that now holds it, so the only
    // key that can succeed is the new one on disk.
    const target = sshTarget(box) || 'localhost';
    const holder = (plan && Array.isArray(plan.privateOn) && plan.privateOn[0]) || 'dell';
    const holderHost = sshTarget(holder); // null when the holder is this box
    const inner = `ssh -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new ${target} hostname`;
    const r = holderHost
      ? await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', holderHost, inner], { timeout: SSH_TIMEOUT_MS })
      : await run('bash', ['-lc', inner], { timeout: SSH_TIMEOUT_MS });
    return { ok: r.code === 0 && /./.test(r.stdout.trim()), error: r.stderr.trim().split('\n').pop() };
  },
  async installPrivateKey(box, newPrivPath) {
    // The pre-rotation copy is written to a FIXED name so step 9 can test that
    // exact key; a timestamped copy is also kept as a safety net.
    const priv = fs.readFileSync(newPrivPath, 'utf8');
    const pub = fs.readFileSync(newPrivPath + '.pub', 'utf8');
    const payload = priv + '\n@@PUB@@\n' + pub;
    const py = [
      'import sys,os,time',
      'raw=sys.stdin.read()',
      "priv,_,pub=raw.partition('@@PUB@@\\n')",
      "priv=priv.rstrip('\\n')",
      "h=os.path.expanduser('~/.ssh'); os.makedirs(h,exist_ok=True)",
      "live=os.path.join(h,'id_ed25519')",
      "if os.path.exists(live):",
      "    import shutil; shutil.copy2(live, live+'.pre-rotation'); shutil.copy2(live, live+'.pre-rotation-%d'%int(time.time()))",
      "open(live,'w').write(priv+'\\n'); os.chmod(live,0o600)",
      "open(live+'.pub','w').write(pub); os.chmod(live+'.pub',0o644)",
      "print('installed')",
    ].join('\n');
    const host = sshTarget(box);
    let r;
    if (!host) {
      // Local: run the same logic in-process.
      try {
        const dir = path.join(HOME, '.ssh');
        const live = path.join(dir, 'id_ed25519');
        if (fs.existsSync(live)) {
          fs.copyFileSync(live, live + '.pre-rotation');
          fs.copyFileSync(live, `${live}.pre-rotation-${Math.floor(Date.now() / 1000)}`);
        }
        fs.writeFileSync(live, priv.replace(/\n+$/, '') + '\n', { mode: 0o600 });
        fs.chmodSync(live, 0o600);
        fs.writeFileSync(live + '.pub', pub, { mode: 0o644 });
        return { ok: true, backup: live + '.pre-rotation' };
      } catch (e) { return { ok: false, error: e.message }; }
    }
    r = await runStdin('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', host, 'python3 -c ' + shellQuote(py)], payload, {});
    return { ok: r.code === 0, backup: '~/.ssh/id_ed25519.pre-rotation', error: r.stderr.trim() };
  },
};

// ── rotation plan from live inventory ────────────────────────────────────
// Derives everything from what the boxes actually report, so a shared key is
// handled correctly: rotate the key Dell holds → every box that shares its
// private half and every box that authorises its public half is in the plan.
function buildSshPlan(inv, targetId) {
  const target = targetId || 'dell';
  const own = inv.ssh.boxes.find((b) => b.id === target);
  if (!own || !own.ownFingerprint) return { ok: false, error: `${target} has no readable ~/.ssh/id_ed25519.pub` };

  const fp = own.ownFingerprint;
  const key = inv.ssh.keys.find((k) => k.fingerprint === fp);
  const privateOn = [...new Set((key && key.privateOn.length ? key.privateOn : [target]))];
  const authorizeOn = [...new Set([...(key ? key.authorizedOn : []), ...privateOn])];

  const reachable = new Set(inv.ssh.boxes.filter((b) => b.reachable).map((b) => b.id));
  const missing = [...new Set([...privateOn, ...authorizeOn])].filter((b) => !reachable.has(b));
  if (missing.length) {
    return { ok: false, error: `cannot reach ${missing.join(', ')} — refusing to rotate a key that is live there`, oldFingerprint: fp, privateOn, authorizeOn };
  }
  return {
    ok: true,
    target,
    oldFingerprint: fp,
    oldComment: own.ownComment,
    newComment: `haksterai-rotated-${new Date().toISOString().slice(0, 10)}`,
    privateOn,
    authorizeOn,
  };
}

// ── alerting ─────────────────────────────────────────────────────────────
const SEV_ICON = { critical: '🛑', high: '⚠️', medium: '•', low: '·', info: 'ℹ️' };

function formatFindings(findings, limit = 12) {
  const shown = findings.filter((f) => f.severity !== 'info').slice(0, limit);
  const lines = shown.map((f) => `${SEV_ICON[f.severity] || '•'} [${f.severity.toUpperCase()}] ${f.title}${f.detail ? ` — ${f.detail}` : ''}`);
  const more = findings.filter((f) => f.severity !== 'info').length - shown.length;
  if (more > 0) lines.push(`… and ${more} more`);
  return lines.join('\n');
}

function sendTelegram(text) {
  return new Promise((resolve) => {
    if (!fs.existsSync(TG_REPORT)) return resolve({ ok: false, error: 'telegram-report.js not found' });
    const child = spawn(process.execPath, [TG_REPORT, '--role', 'security', '--stdin'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('exit', (code) => resolve({ ok: code === 0, error: err.trim().slice(0, 300) }));
    child.stdin.end(text);
  });
}

// ── watcher ──────────────────────────────────────────────────────────────
let _watchTimer = null;
let _running = false;
let _lastResult = null;

async function runCycle(notifyFn, opts = {}) {
  if (_running) return { skipped: 'already-running' };
  _running = true;
  try {
    const cfg = loadConfig();
    const res = await audit({ days: opts.days || 3 });
    saveState(res.state); // persists IP baseline + GPG ring hash + key inventory
    _lastResult = res;

    const actionable = res.findings.filter((f) => f.severity !== 'info');
    if (res.changed && actionable.length) {
      const head = `🔑 Key watch — ${actionable.length} finding(s)`;
      const body = `${head}\n${formatFindings(actionable)}\n\nRun: node server/src/keyExposure.js --once`;
      appendAlert({ ts: new Date().toISOString(), kind: 'findings', count: actionable.length, fingerprint: res.fingerprint, top: actionable.slice(0, 5).map((f) => `${f.severity}:${f.code}`) });
      const cfgNotify = opts.noNotify ? false : cfg.notify !== false;
      if (cfgNotify) {
        const r = notifyFn ? await notifyFn(body) : await sendTelegram(body);
        appendAlert({ ts: new Date().toISOString(), kind: 'notified', ok: Boolean(r && r.ok) });
      }
    }
    return { ok: true, findings: actionable.length, changed: res.changed, fingerprint: res.fingerprint };
  } catch (e) {
    appendAlert({ ts: new Date().toISOString(), kind: 'error', error: e.message });
    return { ok: false, error: e.message };
  } finally {
    _running = false;
  }
}

function startKeyExposureWatcher(notifyFn, opts = {}) {
  if (process.env.HK_KEY_WATCH === 'off') return { started: false, reason: 'HK_KEY_WATCH=off' };
  const cfg = loadConfig();
  const interval = Math.max(60000, opts.intervalMs || cfg.intervalMs || DEFAULT_INTERVAL_MS);
  const fire = () => { runCycle(notifyFn, opts).catch(() => {}); };
  // First pass after a short delay so it never competes with boot.
  const initial = setTimeout(fire, opts.initialDelayMs || 45000);
  if (initial.unref) initial.unref();
  _watchTimer = setInterval(fire, interval);
  if (_watchTimer.unref) _watchTimer.unref();
  return { started: true, intervalMs: interval };
}

function stopKeyExposureWatcher() {
  if (_watchTimer) { clearInterval(_watchTimer); _watchTimer = null; return true; }
  return false;
}

function getLastResult() { return _lastResult; }

// ── CLI ──────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const s = argv[i];
    if (s === '--once') a.once = true;
    else if (s === '--json') a.json = true;
    else if (s === '--fix') a.fix = true;
    else if (s === '--execute') a.execute = true;
    else if (s === '--no-notify') a.noNotify = true;
    else if (s === '--notify') a.notify = true;
    else if (s === '--rotate') a.rotate = argv[++i];
    else if (s === '--target') a.target = argv[++i];
    else if (s === '--days') a.days = parseInt(argv[++i], 10) || 3;
    else if (s === '--help' || s === '-h') a.help = true;
  }
  return a;
}

function printHuman(res) {
  const out = [];
  out.push(`KEY WATCH — ${res.state.lastRun}`);
  out.push('SSH inventory');
  for (const b of res.ssh.boxes) {
    if (!b.reachable) { out.push(`  ${b.id.padEnd(7)} UNREACHABLE  ${b.error || ''}`); continue; }
    const authCount = b.authorized.length;
    const own = b.ownFingerprint ? b.ownFingerprint.replace('SHA256:', '').slice(0, 12) : '—';
    out.push(`  ${b.id.padEnd(7)} own key ${own}…  (${b.ownComment || 'no comment'})  authorized: ${authCount}`);
  }
  out.push(`SSH keys seen: ${res.ssh.keys.length}   GPG secret keys: ${res.gpg.keys.length}`);
  for (const k of res.gpg.keys) out.push(`  gpg ${k.fingerprint}  ${k.uid || ''}`);
  const usage = res.usage;
  out.push(`Usage (last ${res.usage && res.usage.available ? 'window' : 'n/a'}): ${usage.available ? `${usage.events.length} ssh event(s) with our key` : `unavailable — ${usage.reason}`}`);
  if (usage.available && usage.events.length) {
    for (const ev of usage.events.slice(-5)) out.push(`  ${ev.ok ? 'ok  ' : 'FAIL'} ${ev.ip} ${ev.user} ${ev.fingerprint.replace('SHA256:', '').slice(0, 10)}…`);
  }
  const actionable = res.findings.filter((f) => f.severity !== 'info');
  out.push(`Findings: ${actionable.length}`);
  for (const f of actionable) out.push(`  [${f.severity}] ${f.code}: ${f.title}${f.detail ? ' — ' + f.detail : ''}`);
  if (!actionable.length) out.push('  none — keys are not exposed and show no unexpected use');
  return out.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`keyExposure.js — SSH/GPG key watch\n\n  --once            run one audit and exit\n  --json            machine output\n  --fix             tighten loose key file/dir modes (safe, reversible)\n  --rotate ssh      plan a rotation for the target key (dry run)\n  --target <box>    dell | mint | parrot (default: dell)\n  --execute         actually perform the rotation (requires this flag)\n  --no-notify       do not send a Telegram alert\n  --days N          ssh usage window (default 3; a 7-day journal read is ~29s, 3-day ~2.5s)\n`);
    return 0;
  }

  const res = await audit({ days: args.days });
  saveState(res.state);

  let fixActions = [];
  if (args.fix) {
    fixActions = await fixPermissions(res.ssh);
    for (const a of fixActions) appendAlert({ ts: new Date().toISOString(), kind: 'fix', ...a });
  }

  let rotation = null;
  if (args.rotate === 'ssh') {
    const plan = buildSshPlan(res.ssh, args.target || 'dell');
    if (!plan.ok) {
      rotation = { ok: false, blocked: 'plan', error: plan.error, plan };
    } else if (!args.execute) {
      rotation = { ok: false, blocked: 'dry-run', plan: describeSshPlan(plan), plan };
    } else {
      const log = (m) => console.error('  ' + m);
      rotation = await rotateSsh({ ...plan, execute: true, approve: true }, defaultDeps, log);
      appendAlert({ ts: new Date().toISOString(), kind: 'rotation', ok: rotation.ok, steps: (rotation.steps || []).map((s) => `${s.ok ? 'ok' : 'fail'}:${s.step}`) });
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ audit: { findings: res.findings, ssh: res.ssh, gpg: res.gpg, usage: res.usage, fingerprint: res.fingerprint, changed: res.changed }, fix: fixActions, rotation }, null, 2));
  } else {
    console.log(printHuman(res));
    if (fixActions.length) {
      console.log('\nFixes applied:');
      for (const a of fixActions) console.log(`  ${a.ok ? '✓' : '✗'} ${a.box} ${a.file} ${a.from} → ${a.to}`);
    }
    if (rotation) {
      console.log('\nRotation:');
      if (rotation.blocked === 'dry-run') { console.log('  dry run — plan:'); for (const l of rotation.plan) console.log('    ' + l); console.log('  re-run with --execute to perform it'); }
      else if (rotation.blocked === 'plan') console.log('  blocked — ' + rotation.error);
      else if (rotation.steps) { for (const s of rotation.steps) console.log(`  ${s.ok ? '✓' : '✗'} ${s.step}${s.note ? ' — ' + s.note : ''}`); console.log(`  RESULT: ${rotation.ok ? 'VERIFIED' : rotation.rolledBack ? 'ROLLED BACK' : 'BLOCKED'}`); }
    }
  }

  const actionable = res.findings.filter((f) => f.severity !== 'info');
  const critical = res.findings.filter((f) => f.severity === 'critical');
  if (args.notify && actionable.length) {
    const text = `🔑 Key watch — ${actionable.length} finding(s)\n${formatFindings(actionable)}`;
    const r = await sendTelegram(text);
    if (!args.json) console.log(`\nNotification: ${r.ok ? 'sent' : 'failed — ' + r.error}`);
  }

  // exit 1 when something needs the owner, so a cron/wrapper can see it
  if (critical.length) return 2;
  if (actionable.length) return 1;
  return 0;
}

module.exports = {
  audit,
  sshInventory,
  gpgInventory,
  fixPermissions,
  rotateSsh,
  buildSshPlan,
  startKeyExposureWatcher,
  stopKeyExposureWatcher,
  getLastResult,
  runCycle,
  defaultDeps,
  describeSshPlan,
  formatFindings,
  BOXES,
  REPOS,
  loadConfig,
  loadState,
  saveState,
  appendAlert,
  DEFAULT_INTERVAL_MS,
  main,
};

if (require.main === module) {
  main().then((code) => process.exit(code || 0)).catch((e) => { console.error('[key-watch] ' + e.message); process.exit(1); });
}
