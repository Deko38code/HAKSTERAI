// key-exposure-probe.mjs — proves the SSH verify-before-revoke rotation state
// machine WITHOUT touching a real key. Every dep is faked and every failure
// branch is exercised, so the ordering guarantee ("the old key is never removed
// until the new one is proven to open every box") is pinned, not assumed.
//
// This is the §13/§50 evidence for keyExposure.rotateSsh: a change to the
// rotation is done only when this passes.
//
// Run: node server/__smoke__/key-exposure-probe.mjs

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const m = require('../src/keyExposure.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};

// A fake mesh: authorized_keys per box, plus a call log so we can assert ORDER.
function makeDeps(overrides = {}) {
  const calls = [];
  const authorized = new Map(); // box -> array of lines
  for (const b of ['dell', 'mint', 'parrot']) authorized.set(b, ['ssh-ed25519 AAAAB3OLDKEY old@haksterai']);

  const deps = {
    calls,
    authorized,
    async mkTempDir() { calls.push('mkTempDir'); return '/tmp/fake-kwrot'; },
    async cleanupTemp() { calls.push('cleanupTemp'); },
    async generateKey() {
      calls.push('generateKey');
      return { ok: true, privPath: '/tmp/fake-kwrot/id_ed25519_new', pub: 'ssh-ed25519 AAAAB3NEWKEY', fingerprint: 'SHA256:NEWKEYFPR', comment: 'haksterai-rotated-test' };
    },
    currentPrivPath() { return '/home/ghost/.ssh/id_ed25519'; },
    async snapshotAuthorized(box) {
      calls.push('snapshot:' + box);
      return (authorized.get(box) || []).join('\n') + '\n';
    },
    async restoreAuthorized(box, text) {
      calls.push('restore:' + box);
      authorized.set(box, text.split('\n').filter(Boolean));
    },
    async appendAuthorized(box, line) {
      calls.push('append:' + box);
      if (overrides.appendFailOn === box) return { ok: false, error: 'disk full (fake)' };
      authorized.get(box).push(line);
      return { ok: true };
    },
    async verifyKey({ keyPath, box }) {
      calls.push('verifyKey:' + keyPath.split('/').pop() + ':' + box);
      if (overrides.newKeyFailsOn === box && /new/.test(keyPath)) return { ok: false, error: 'auth failed (fake)' };
      if (overrides.oldKeyBroken && /id_ed25519$/.test(keyPath)) return { ok: false, error: 'old broken (fake)' };
      return { ok: true };
    },
    async verifyInstalled(box) {
      calls.push('verifyInstalled:' + box);
      if (overrides.installedFailsOn === box) return { ok: false, error: 'installed auth failed (fake)' };
      return { ok: true };
    },
    async installPrivateKey(box) {
      calls.push('install:' + box);
      if (overrides.installFailsOn === box) return { ok: false, error: 'perm denied (fake)' };
      return { ok: true };
    },
    async removeAuthorized(box, fp) {
      calls.push('remove:' + box);
      const before = authorized.get(box).length;
      authorized.set(box, authorized.get(box).filter((l) => !l.includes('OLDKEY')));
      return { removed: before - authorized.get(box).length };
    },
    async oldKeyStillAuthenticates(box) {
      calls.push('oldAuth:' + box);
      if (overrides.oldStillAuthenticates) return { authenticated: true, definitive: true };
      return { authenticated: false, definitive: true };
    },
  };
  return deps;
}

function basePlan(extra = {}) {
  return {
    ok: true, target: 'dell', oldFingerprint: 'SHA256:OLDKEYFPR', oldComment: 'old@haksterai',
    newComment: 'haksterai-rotated-test', privateOn: ['dell', 'mint'], authorizeOn: ['dell', 'mint', 'parrot'],
    execute: true, approve: true, reason: 'probe', ...extra,
  };
}

const cfg = m.loadConfig();
const autoRotateOn = Boolean(cfg.autoRotate && cfg.autoRotate.ssh);

// ── 1. dry run touches nothing ────────────────────────────────────────────
{
  const deps = makeDeps();
  const r = await m.rotateSsh(basePlan({ execute: false }), deps);
  ok('dry run is blocked', r.ok === false && r.blocked === 'dry-run');
  ok('dry run calls no dep', deps.calls.length === 0, 'calls=' + deps.calls.join(','));
}

// ── 2. approval required (only meaningful while autoRotate.ssh is off) ──────
{
  if (!autoRotateOn) {
    const deps = makeDeps();
    const r = await m.rotateSsh(basePlan({ approve: false }), deps);
    ok('approval-required when autoRotate off and no approve', r.ok === false && r.blocked === 'approval-required');
    ok('approval-required calls no dep', deps.calls.length === 0);
  } else {
    console.log('  • approval-required case skipped (ambient autoRotate.ssh=true)');
  }
}

// ── 3. happy path: 9 ordered steps, old removed only after new proven ──────
{
  const deps = makeDeps();
  const r = await m.rotateSsh(basePlan(), deps);
  ok('happy path ok', r.ok === true, JSON.stringify(r.steps && r.steps.find((s) => !s.ok)));
  ok('happy path removed lines', r.removedLines === 3, 'removed=' + r.removedLines);
  ok('happy path new fingerprint reported', r.newFingerprint === 'SHA256:NEWKEYFPR');
  const iVerifyNew = deps.calls.findIndex((c) => c.startsWith('verifyKey:id_ed25519_new'));
  const iInstall = deps.calls.findIndex((c) => c.startsWith('install:'));
  const iVerifyInstalled = deps.calls.findIndex((c) => c.startsWith('verifyInstalled:'));
  const iRemove = deps.calls.findIndex((c) => c.startsWith('remove:'));
  const iOldAuth = deps.calls.findIndex((c) => c.startsWith('oldAuth:'));
  ok('new key verified before install', iVerifyNew >= 0 && iVerifyNew < iInstall);
  ok('install before verify-installed', iInstall < iVerifyInstalled);
  ok('verify-installed before old-key removal', iVerifyInstalled >= 0 && iVerifyInstalled < iRemove);
  ok('old-key rejection checked after removal', iRemove < iOldAuth);
  ok('temp dir cleaned up', deps.calls.includes('cleanupTemp'));
}

// ── 4. new key fails to open a box → rollback, old key NEVER removed ───────
{
  const deps = makeDeps({ newKeyFailsOn: 'mint' });
  const r = await m.rotateSsh(basePlan(), deps);
  ok('new-key failure aborts', r.ok === false && r.rolledBack === true);
  ok('new-key failure never removes old key', !deps.calls.some((c) => c.startsWith('remove:')));
  ok('new-key failure restores appended boxes', deps.calls.some((c) => c.startsWith('restore:')));
}

// ── 5. old key already broken pre-removal → abort, never removed ──────────
{
  const deps = makeDeps({ oldKeyBroken: true });
  const r = await m.rotateSsh(basePlan(), deps);
  ok('old-key-broken aborts', r.ok === false && r.rolledBack === true);
  ok('old-key-broken never removes old key', !deps.calls.some((c) => c.startsWith('remove:')));
}

// ── 6. install failure → old private untouched, old pub stays authorised ──
{
  const deps = makeDeps({ installFailsOn: 'dell' });
  const r = await m.rotateSsh(basePlan(), deps);
  ok('install failure reports not-ok', r.ok === false);
  ok('install failure never removes old key', !deps.calls.some((c) => c.startsWith('remove:')));
}

// ── 7. installed-verify failure → restore old lines, rollback ─────────────
{
  const deps = makeDeps({ installedFailsOn: 'parrot' });
  const r = await m.rotateSsh(basePlan(), deps);
  ok('installed-verify failure rolls back', r.ok === false && r.rolledBack === true);
  ok('installed-verify failure never removes old key', !deps.calls.some((c) => c.startsWith('remove:')));
  ok('installed-verify failure restores old lines', deps.calls.some((c) => c.startsWith('restore:')));
}

// ── 8. removal did not land → CRITICAL, old lines restored ────────────────
{
  const deps = makeDeps({ oldStillAuthenticates: true });
  const r = await m.rotateSsh(basePlan(), deps);
  ok('removal-did-not-land is critical', r.ok === false && r.severity === 'critical');
  ok('removal-did-not-land restored old lines', deps.calls.some((c) => c.startsWith('restore:')));
}

// ── 9. append fails midway → already-appended boxes rolled back ───────────
{
  const deps = makeDeps({ appendFailOn: 'mint' });
  const r = await m.rotateSsh(basePlan(), deps);
  ok('append failure rolls back', r.ok === false && r.rolledBack === true);
  ok('append failure never removes old key', !deps.calls.some((c) => c.startsWith('remove:')));
  ok('append failure restores first appended box', deps.calls.includes('restore:dell'));
}

// ── 10. no-spam invariant (live-gated: needs the real audit/state file) ─────
// Guards the bug found 2026-12-09: state.lastFingerprint was read but never
// written, so `changed` was permanently true and the watcher re-alerted every
// interval. Run with PROBE_LIVE=1 to exercise the real audit twice.
if (process.env.PROBE_LIVE === '1') {
  let notified = 0;
  const stub = async () => { notified++; return { ok: true }; };
  const r1 = await m.runCycle(stub);
  const r2 = await m.runCycle(stub);
  ok('live: second cycle is unchanged (no spam)', r2.changed === false, 'changed=' + r2.changed + ' (first=' + r1.changed + ')');
  ok('live: at most one notification across two cycles', notified <= 1, 'notified=' + notified);
} else {
  console.log('  • live no-spam check skipped (set PROBE_LIVE=1 to run the real audit twice)');
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
