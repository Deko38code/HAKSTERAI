'use strict';
/**
 * btc-quantum-probe.mjs — proves the post-quantum layer before it is trusted
 * with anything. No network: the audit's fetcher is injected.
 *
 * Checks:
 *   - ML-KEM / ML-DSA / SLH-DSA are actually available on this Node
 *   - hybrid envelope round-trips text and binary
 *   - a flipped ciphertext, KEM ciphertext or wrong prefix is rejected (GCM)
 *   - ML-DSA sign/verify, tamper rejection, and rejection under a different key
 *   - key files are mode 600 in a 700 dir, and no private key appears in status()
 *   - classifyAddress: taproot, spent+balance, spent+empty, reused, fresh, unknown
 *   - audit totals at-risk sats and counts unmeasured honestly
 *   - offline audit never reports an address as "clean"
 *   - readiness is AT-RISK with exposed funds, PQC-READY once provisioned and clean
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'btc-quantum-'));
process.env.BTC_QUANTUM_KEY_DIR = path.join(tmp, 'keys');
const q = require(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'btcQuantum.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

console.log('btc-quantum probe');

// ── 1. capability
const av = q.available();
ok('ML-KEM-768 available', av.kem.available === true);
ok('ML-DSA-65 available', av.signature.available === true);
ok('SLH-DSA fallback available', av.signatureFallback.available === true);

// ── 2. hybrid encryption
const text = 'seed backup — do not print';
const env1 = q.hybridEncrypt(text);
ok('envelope has HQ1 prefix and 5 parts', env1.startsWith('HQ1|') && env1.split('|').length === 5);
ok('text round-trips', q.hybridDecrypt(env1).toString('utf8') === text);
ok('envelope is non-deterministic', q.hybridEncrypt(text) !== env1);
const bin = Buffer.from([0, 1, 2, 250, 255]);
ok('binary round-trips', q.hybridDecrypt(q.hybridEncrypt(bin)).equals(bin));

// ── 3. tamper rejection
const parts = env1.split('|');
const flip = (s) => { const b = Buffer.from(s, 'base64'); b[0] ^= 0x01; return b.toString('base64'); };
ok('tampered ciphertext rejected', throws(() => q.hybridDecrypt([parts[0], parts[1], parts[2], parts[3], flip(parts[4])].join('|'))));
ok('tampered KEM ciphertext rejected', throws(() => q.hybridDecrypt([parts[0], flip(parts[1]), parts[2], parts[3], parts[4]].join('|'))));
ok('tampered tag rejected', throws(() => q.hybridDecrypt([parts[0], parts[1], parts[2], flip(parts[3]), parts[4]].join('|'))));
ok('wrong prefix rejected', throws(() => q.hybridDecrypt('XX1' + env1.slice(3))));

// ── 4. signatures
const msg = Buffer.from('trade:buy 0.01 BTC @ 91250');
const s1 = q.sign(msg);
ok('ML-DSA-65 signature reported', s1.algorithm === 'ml-dsa-65');
ok('signature verifies', q.verify(msg, s1.signature) === true);
ok('tampered message fails', q.verify(Buffer.from('trade:buy 1.00 BTC @ 91250'), s1.signature) === false);
const sk = q.ensureKeys(); // keeps sign key in place; verify under a different label below
const sOther = q.sign(msg, { label: 'other' });
ok('signature from another key fails here', q.verify(msg, sOther.signature) === false);
ok('conservative SLH-DSA round-trip', q.verify(msg, q.sign(msg, { conservative: true }).signature, { conservative: true }) === true);

// ── 5. key hygiene
const kemFile = q._internal.keyPath('kem', 'btc');
const mode = fs.statSync(kemFile).mode & 0o777;
ok('key file is mode 600', mode === 0o600, `mode ${mode.toString(8)}`);
const dirMode = fs.statSync(path.dirname(kemFile)).mode & 0o777;
ok('key dir is mode 700', dirMode === 0o700, `mode ${dirMode.toString(8)}`);
const st = q.status();
const body = JSON.stringify(st);
ok('status reports both key fingerprints', !!st.keys.kem?.fingerprint && !!st.keys.sign?.fingerprint);
ok('status leaks no private material', !/privateKey/.test(body) && !body.includes('"' + 'PRIVATE'));
ok('status fingerprints are prefixed hashes', /^sha256:[0-9a-f]{32}$/.test(st.keys.kem.fingerprint));

// ── 6. address classification
const crit = q.classifyAddress({ address: 'bc1p' + 'q'.repeat(50), balanceSats: 150000, spentCount: 0, fundedCount: 1, invoiceUses: 1, queried: true });
ok('taproot with balance is critical', crit.level === 'critical' && crit.atRiskSats === 150000 && crit.exposure === 'pubkey-in-output');
const spentBal = q.classifyAddress({ address: 'bc1qabc', balanceSats: 5000, spentCount: 2, fundedCount: 2, invoiceUses: 1, queried: true });
ok('spent address with balance is critical', spentBal.level === 'critical' && spentBal.atRiskSats === 5000);
const spentEmpty = q.classifyAddress({ address: '1Abc', balanceSats: 0, spentCount: 1, fundedCount: 1, invoiceUses: 1, queried: true });
ok('spent but empty is exposed-empty (no sats at risk)', spentEmpty.level === 'exposed-empty' && spentEmpty.atRiskSats === 0);
const reused = q.classifyAddress({ address: 'bc1qreuse', balanceSats: 100, spentCount: 0, fundedCount: 3, invoiceUses: 3, queried: true });
ok('reused is watch, not at risk', reused.level === 'watch' && reused.atRisk === false);
const fresh = q.classifyAddress({ address: 'bc1qfresh', balanceSats: 100, spentCount: 0, fundedCount: 1, invoiceUses: 1, queried: true });
ok('fresh unspent address is clean', fresh.level === 'clean' && fresh.exposure === 'unpublished');
const unknown = q.classifyAddress({ address: 'bc1qx', queried: false });
ok('unqueried is unknown, never clean', unknown.level === 'unknown' && unknown.exposure === 'unknown');

// ── 7. audit aggregation with an injected fetcher
const addresses = [
  { address: 'bc1pEXPOSED', invoiceUses: 1 },
  { address: 'bc1qFRESH', invoiceUses: 1 },
  { address: 'bc1qBROKEN', invoiceUses: 2 },
];
const fakeFetch = async (a) => {
  if (a === 'bc1pEXPOSED') return { address: a, receivedSats: 200000, spentSats: 0, balanceSats: 200000, fundedCount: 1, spentCount: 0, queried: true };
  if (a === 'bc1qFRESH') return { address: a, receivedSats: 50000, spentSats: 0, balanceSats: 50000, fundedCount: 1, spentCount: 0, queried: true };
  throw new Error('mempool 503');
};
const audited = await q.auditAddresses({ addresses, fetchInfo: fakeFetch });
ok('audit counted every address', audited.audited === 3);
ok('at-risk sats total only exposed balance', audited.atRiskSats === 200000 && audited.atRiskBtc === 0.002);
ok('fetch failure counted as unmeasured, not clean', audited.unmeasured === 1 && audited.clean.length === 1);
ok('critical list names the exposed address', audited.critical.length === 1 && audited.critical[0].address === 'bc1pEXPOSED');
ok('recommendations call for a sweep', q.recommendations(audited).some((r) => /Sweep/.test(r)));

// ── 8. offline audit is honest
const offlineAudit = await q.auditAddresses({ addresses, offline: true });
ok('offline audit measures nothing', offlineAudit.unmeasured === 3 && offlineAudit.clean.length === 0);
ok('offline audit claims no safe address', offlineAudit.addresses.every((r) => r.level === 'unknown'));
ok('offline recommendation says unmeasured', q.recommendations(offlineAudit).some((r) => /unmeasured/.test(r)));

// ── 9. readiness
const atRisk = q.readiness(audited);
ok('readiness AT-RISK with exposed funds', atRisk.verdict === 'AT-RISK' && atRisk.primitivesReady === true);
const cleanAudit = await q.auditAddresses({ addresses: [{ address: 'bc1qFRESH', invoiceUses: 1 }], fetchInfo: async (a) => ({ address: a, receivedSats: 1000, spentSats: 0, balanceSats: 1000, fundedCount: 1, spentCount: 0, queried: true }) });
ok('readiness PQC-READY once provisioned and clean', q.readiness(cleanAudit).verdict === 'PQC-READY');

// ── 10. wallet-wide derivation (only when an xpub is configured)
const ZPUB = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const cursorFile = path.join(tmp, 'cursor.json');
fs.writeFileSync(cursorFile, JSON.stringify({ next: 2 }));
process.env.BTC_ONCHAIN_XPUB = ZPUB;
process.env.BTC_ADDRESS_CURSOR = cursorFile;
const w = q.walletAddresses();
ok('wallet derives every issued address', w.available === true && w.addresses.length === 2);
ok('first derived address matches the BIP84 vector', w.addresses[0]?.address === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu');
ok('derived addresses never expose the xpub', !JSON.stringify(w).includes(ZPUB));
delete process.env.BTC_ONCHAIN_XPUB;
ok('no xpub means wallet audit is unavailable, not empty-safe', q.walletAddresses().available === false);

// ── cleanup
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
console.log(`\nbtc-quantum: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
