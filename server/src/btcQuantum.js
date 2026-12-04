'use strict';
/**
 * btcQuantum.js — the post-quantum layer for our Bitcoin infrastructure.
 *
 * Owner (2026-12-05): "add quantum to our btc infrastructure".
 *
 * What quantum actually changes for Bitcoin, stated honestly:
 *   - Mining is not the risk. Quantum speed-up on SHA-256 (Grover) is quadratic,
 *     and Bitcoin's difficulty retargets anyway. No quantum machine mines BTC.
 *   - The real risk is ECDSA (secp256k1) via Shor's algorithm. But a public key is
 *     only at risk once it is VISIBLE on-chain:
 *       * a legacy / P2PKH / P2WPKH output publishes only a hash160 until it is
 *         SPENT — the spending input then reveals the full public key;
 *       * a P2TR (bc1p…) output publishes the x-only key in the scriptPubKey
 *         immediately, before it is ever spent — the worst case;
 *       * a reused address is spent/revealed repeatedly and links every payment.
 *     So funds on a fresh, never-spent P2PKH/P2WPKH address are safe until they
 *     move; the moment they move, the key is public and a future CRQC could
 *     derive the private key and take any remaining balance.
 *
 * This module therefore does two real things and invents nothing:
 *   1. AUDIT — classify our actual receive addresses (from the live invoice
 *      ledger + mempool.space, read-only) as exposed / reused / clean, and total
 *      the BTC sitting on exposed keys.
 *   2. PROTECT — FIPS 203/204/205 primitives now available natively in Node 24:
 *      ML-KEM-768 hybrid encryption (ML-KEM + AES-256-GCM) for secrets/backups,
 *      ML-DSA-65 signatures for trade and audit records, SLH-DSA as a hash-based
 *      fallback. Keys live in data/quantum-keys (mode 600), never printed.
 *
 * Nothing here fakes a result: with no network the audit says exposure is
 * UNKNOWN rather than "safe"; with no key the readiness is PARTIAL, not ready.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const KEY_DIR = process.env.BTC_QUANTUM_KEY_DIR || path.join(DATA_DIR, 'quantum-keys');
const INVOICE_FILE = process.env.BTC_INVOICE_FILE || path.join(DATA_DIR, 'btc-invoices.json');

const KEM_ALG = 'ml-kem-768';           // FIPS 203
const SIG_ALG = 'ml-dsa-65';            // FIPS 204
const SIG_FALLBACK_ALG = 'slh-dsa-sha2-128s'; // FIPS 205 (hash-based, conservative)
const ENVELOPE_PREFIX = 'HQ1';
const HKDF_INFO = Buffer.from('hakster-btc-quantum/v1');
const DEFAULT_API = (process.env.BTC_ONCHAIN_API || 'https://mempool.space/api').replace(/\/+$/, '');
const MAX_AUDIT_ADDRESSES = 25;
const FETCH_TIMEOUT_MS = 6000;

// ── primitives ───────────────────────────────────────────────────────────────

function algorithmAvailable(alg) {
  try { crypto.generateKeyPairSync(alg); return true; } catch { return false; }
}

function available() {
  return {
    node: process.version,
    kem: { algorithm: KEM_ALG, available: algorithmAvailable(KEM_ALG) },
    signature: { algorithm: SIG_ALG, available: algorithmAvailable(SIG_ALG) },
    signatureFallback: { algorithm: SIG_FALLBACK_ALG, available: algorithmAvailable(SIG_FALLBACK_ALG) },
  };
}

function ensureKeyDir() {
  if (!fs.existsSync(KEY_DIR)) fs.mkdirSync(KEY_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(KEY_DIR, 0o700); } catch { /* already restrictive */ }
}

function keyPath(kind, label) {
  const safe = String(label || 'btc').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  return path.join(KEY_DIR, `${kind}-${safe}.json`);
}

function safeLabel(label) { return String(label || 'btc').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64); }

/** Load a keypair from disk, or create it once. Returns KeyObjects only. */
function loadOrCreateKeypair(kind, label) {
  const alg = kind === 'kem' ? KEM_ALG : (kind === 'slh' ? SIG_FALLBACK_ALG : SIG_ALG);
  if (!algorithmAvailable(alg)) throw new Error(`${alg} is not available in this Node build`);
  const file = keyPath(kind, label);
  if (fs.existsSync(file)) {
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (rec.algorithm !== alg) throw new Error(`key ${path.basename(file)} was created for ${rec.algorithm}, not ${alg}`);
    const privateKey = crypto.createPrivateKey({ key: Buffer.from(rec.privateKey, 'base64'), format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey({ key: Buffer.from(rec.publicKey, 'base64'), format: 'der', type: 'spki' });
    return { privateKey, publicKey, created: false, file };
  }
  ensureKeyDir();
  const kp = crypto.generateKeyPairSync(alg);
  const rec = {
    version: 1,
    algorithm: alg,
    label: safeLabel(label),
    createdAt: new Date().toISOString(),
    publicKey: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, created: true, file };
}

function fingerprint(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return `sha256:${crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)}`;
}

/** Public, safe-to-show identity of our keys. Never includes private material. */
function status() {
  const out = available();
  const keys = {};
  for (const [kind, file] of [['kem', keyPath('kem', 'btc')], ['sign', keyPath('sign', 'btc')]]) {
    if (!fs.existsSync(file)) { keys[kind] = null; continue; }
    try {
      const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
      keys[kind] = { algorithm: rec.algorithm, label: rec.label, createdAt: rec.createdAt,
        fingerprint: fingerprint(crypto.createPublicKey({ key: Buffer.from(rec.publicKey, 'base64'), format: 'der', type: 'spki' })) };
    } catch { keys[kind] = { error: 'unreadable key record' }; }
  }
  return { ...out, keys, keyDir: KEY_DIR };
}

// ── hybrid encryption (ML-KEM-768 + AES-256-GCM) ─────────────────────────────

function deriveAesKey(sharedKey, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', sharedKey, salt, HKDF_INFO, 32));
}

/**
 * Encrypt bytes under the ML-KEM public key of `label`.
 * Envelope: HQ1|<kemCiphertext>|<iv>|<tag>|<ciphertext>  (each base64)
 * The KEM ciphertext is bound because a wrong shared key fails GCM auth.
 */
function hybridEncrypt(plaintext, opts = {}) {
  const label = opts.label || 'btc';
  const { publicKey } = loadOrCreateKeypair('kem', label);
  const buf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const { sharedKey, ciphertext: kemCt } = crypto.encapsulate(publicKey);
  const iv = crypto.randomBytes(12);
  const key = deriveAesKey(sharedKey, iv);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(ENVELOPE_PREFIX));
  const ct = Buffer.concat([cipher.update(buf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [ENVELOPE_PREFIX, kemCt.toString('base64'), iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join('|');
}

function hybridDecrypt(envelope, opts = {}) {
  const label = opts.label || 'btc';
  const parts = String(envelope).split('|');
  if (parts.length !== 5 || parts[0] !== ENVELOPE_PREFIX) throw new Error('not an HQ1 envelope');
  const [, kemB64, ivB64, tagB64, ctB64] = parts;
  const { privateKey } = loadOrCreateKeypair('kem', label);
  const sharedKey = crypto.decapsulate(privateKey, Buffer.from(kemB64, 'base64'));
  const key = deriveAesKey(sharedKey, Buffer.from(ivB64, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAAD(Buffer.from(ENVELOPE_PREFIX));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const out = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
  return out;
}

/** Seal a file to `<file>.qp` (additive; the source file is never modified). */
function sealFile(srcPath, destPath) {
  const src = fs.readFileSync(srcPath);
  const env = hybridEncrypt(src, { label: 'btc' });
  const dest = destPath || `${srcPath}.qp`;
  fs.writeFileSync(dest, env, { mode: 0o600 });
  return { file: dest, bytes: src.length, envelope: 'HQ1', algorithm: KEM_ALG };
}

// ── signatures (ML-DSA-65, SLH-DSA fallback) ─────────────────────────────────

function sign(data, opts = {}) {
  const label = opts.label || 'btc';
  const kind = opts.conservative ? 'slh' : 'sign';
  const { privateKey } = loadOrCreateKeypair(kind, label);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const sig = crypto.sign(null, buf, privateKey);
  return { algorithm: kind === 'slh' ? SIG_FALLBACK_ALG : SIG_ALG, signature: sig.toString('base64') };
}

function verify(data, signatureB64, opts = {}) {
  const label = opts.label || 'btc';
  const kind = opts.conservative ? 'slh' : 'sign';
  const { publicKey } = loadOrCreateKeypair(kind, label);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  try { return crypto.verify(null, buf, publicKey, Buffer.from(signatureB64, 'base64')); }
  catch { return false; }
}

// ── Bitcoin address exposure audit ───────────────────────────────────────────

/**
 * Pure classifier — unit-testable without any network.
 * info: { address, receivedSats, spentSats, balanceSats, fundedCount, spentCount, invoiceUses }
 */
function classifyAddress(info) {
  const address = String(info.address || '');
  const balanceSats = Number(info.balanceSats) || 0;
  const spentCount = Number(info.spentCount) || 0;
  const fundedCount = Number(info.fundedCount) || 0;
  const invoiceUses = Number(info.invoiceUses) || 0;
  const reuse = Math.max(fundedCount, invoiceUses);

  const taproot = /^bc1p/i.test(address);           // x-only key visible in the output
  const spent = spentCount > 0;                      // spending input revealed the key
  const exposedOnChain = taproot || spent;

  let exposure = 'unknown';
  let level = 'unknown';
  if (info.queried === false) {
    exposure = 'unknown'; level = 'unknown';
  } else if (taproot) {
    exposure = 'pubkey-in-output'; level = balanceSats > 0 ? 'critical' : 'exposed-empty';
  } else if (spent) {
    exposure = 'pubkey-revealed-by-spend'; level = balanceSats > 0 ? 'critical' : 'exposed-empty';
  } else if (reuse > 1) {
    exposure = 'reused'; level = 'watch';
  } else {
    exposure = 'unpublished'; level = 'clean';
  }

  return {
    address,
    exposure,
    level,
    balanceSats,
    atRisk: exposedOnChain,
    atRiskSats: exposedOnChain ? balanceSats : 0,
    reuse,
    spentCount,
    fundedCount,
    invoiceUses,
    advice: level === 'critical'
      ? 'Move these funds now to a fresh, never-used address; every future spend re-exposes the key.'
      : level === 'exposed-empty'
        ? 'Empty but exposed — never reuse this address; it can never hold funds safely again.'
        : level === 'watch'
          ? 'Reused address — switch to one fresh address per invoice (the ledger already allocates one).'
          : level === 'clean'
            ? 'Key unpublished. Safe until first spend; treat the spend as the exposure moment.'
            : 'Exposure not measured — run with network access to classify.',
  };
}

async function fetchAddressInfo(address, api = DEFAULT_API) {
  const url = `${api}/address/${encodeURIComponent(address)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`mempool ${res.status}`);
  const d = await res.json();
  const c = d.chain_stats || {};
  const m = d.mempool_stats || {};
  const funded = (Number(c.funded_txo_sum) || 0) + (Number(m.funded_txo_sum) || 0);
  const spent = (Number(c.spent_txo_sum) || 0) + (Number(m.spent_txo_sum) || 0);
  return {
    address,
    receivedSats: funded,
    spentSats: spent,
    balanceSats: funded - spent,
    fundedCount: (Number(c.funded_txo_count) || 0) + (Number(m.funded_txo_count) || 0),
    spentCount: (Number(c.spent_txo_count) || 0) + (Number(m.spent_txo_count) || 0),
    queried: true,
  };
}

/** Addresses from our own invoice ledger, with how many invoices used each. */
function invoiceAddresses(file = INVOICE_FILE) {
  const counts = new Map();
  let invoices = [];
  try {
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    invoices = Array.isArray(store) ? store : Object.values(store.invoices || {});
  } catch { return { addresses: [], invoices: 0 }; }
  for (const inv of invoices) {
    const a = inv && inv.address;
    if (!a) continue;
    counts.set(a, (counts.get(a) || 0) + 1);
  }
  return { addresses: [...counts.entries()].map(([address, invoiceUses]) => ({ address, invoiceUses })), invoices: invoices.length };
}

/**
 * Every receive address our on-chain wallet has issued, derived from the xpub
 * and the persisted cursor — so the audit covers addresses even if the invoice
 * ledger is pruned. The xpub itself is never returned or logged.
 */
function walletAddresses() {
  const xpub = String(process.env.BTC_ONCHAIN_XPUB || '').trim();
  const cursorFile = process.env.BTC_ADDRESS_CURSOR || path.join(DATA_DIR, 'btc-address-cursor.json');
  if (!xpub) return { available: false, reason: 'BTC_ONCHAIN_XPUB not set', next: 0, addresses: [] };
  let next = 0;
  try { next = Number(JSON.parse(fs.readFileSync(cursorFile, 'utf8')).next) || 0; } catch { next = 0; }
  next = Math.max(0, Math.min(Math.floor(next), 200)); // bounded: never derive an unbounded set
  const btcHd = require('./btcHd');
  const addresses = [];
  for (let i = 0; i < next; i++) {
    try { addresses.push({ address: btcHd.deriveAddress(xpub, 0, i).address, index: i, source: 'wallet' }); }
    catch { break; } // a bad xpub yields zero addresses, never a fabricated one
  }
  return { available: true, next, addresses };
}

/** Invoice-ledger addresses merged with wallet-derived ones (deduped). */
function auditSources() {
  const inv = invoiceAddresses();
  const w = walletAddresses();
  const map = new Map();
  for (const a of inv.addresses) map.set(a.address, { address: a.address, invoiceUses: a.invoiceUses, source: 'invoice' });
  for (const a of w.addresses) if (!map.has(a.address)) map.set(a.address, { address: a.address, invoiceUses: 0, source: 'wallet' });
  return { invoices: inv.invoices, wallet: { available: w.available, next: w.next }, addresses: [...map.values()] };
}

/**
 * Audit addresses. Network is optional: pass {offline:true} or inject fetchInfo
 * (used by the probe) to classify without calling mempool.space.
 */
async function auditAddresses(opts = {}) {
  const list = Array.isArray(opts.addresses) ? opts.addresses.slice(0, MAX_AUDIT_ADDRESSES) : [];
  const fetchInfo = opts.fetchInfo || ((a) => fetchAddressInfo(a, opts.api || DEFAULT_API));
  const offline = opts.offline === true;
  const concurrency = Math.max(1, Math.min(5, Number(opts.concurrency) || 5));
  const results = new Array(list.length);
  if (offline) {
    list.forEach((item, i) => { results[i] = classifyAddress({ address: item.address, invoiceUses: item.invoiceUses || 0, queried: false }); });
  } else {
    // Bounded pool: 25 addresses at 5 concurrent × 6 s timeout ≈ 30 s worst case,
    // never an unbounded fan-out against a public explorer.
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        const item = list[i];
        const base = { address: item.address, invoiceUses: item.invoiceUses || 0 };
        try {
          const info = await fetchInfo(item.address);
          results[i] = classifyAddress({ ...base, ...info, queried: true });
        } catch (err) {
          results[i] = { ...classifyAddress({ ...base, queried: false }), error: String(err.message || err).slice(0, 80) };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  }
  const atRiskSats = results.reduce((s, r) => s + (r.atRiskSats || 0), 0);
  const unmeasured = results.filter((r) => r.exposure === 'unknown').length;
  return {
    audited: results.length,
    unmeasured,
    atRiskSats,
    atRiskBtc: atRiskSats / 1e8,
    critical: results.filter((r) => r.level === 'critical'),
    exposedEmpty: results.filter((r) => r.level === 'exposed-empty'),
    watch: results.filter((r) => r.level === 'watch'),
    clean: results.filter((r) => r.level === 'clean'),
    addresses: results,
  };
}

function recommendations(audit) {
  const out = [];
  if (audit.critical.length) {
    out.push(`Sweep ${audit.critical.length} exposed address(es) holding ${audit.atRiskBtc} BTC to a fresh single-use address now.`);
  }
  for (const r of audit.critical.slice(0, 3)) out.push(`  · ${r.address} — ${r.exposure}, ${r.balanceSats} sats.`);
  if (audit.watch.length) out.push(`${audit.watch.length} reused address(es) — enforce one fresh address per invoice.`);
  if (audit.unmeasured) out.push(`${audit.unmeasured} address(es) unmeasured — rerun with network access; do not treat them as safe.`);
  if (!audit.audited) out.push('No receive addresses in the ledger yet — the audit begins with the first on-chain invoice.');
  out.push('Seal the xpub / seed backup under the ML-KEM-768 envelope (sealFile) — a plaintext backup is the easiest key theft.');
  out.push('Sign trade and payout records with ML-DSA-65 so a future quantum attacker cannot forge history.');
  out.push('AES-256 stays safe (Grover only halves it to ~128-bit); quantum does not speed up mining or confirmations.');
  return out;
}

function readiness(audit) {
  const av = available();
  const keys = status().keys;
  const primitivesReady = av.kem.available && av.signature.available && !!keys.kem && !!keys.sign;
  if (audit && audit.atRiskSats > 0) return { verdict: 'AT-RISK', primitivesReady, reason: 'funds sit on addresses whose public key is already visible on-chain' };
  if (!primitivesReady) return { verdict: 'PARTIAL', primitivesReady, reason: 'PQC keys not provisioned yet (call ensureKeys)' };
  if (audit && audit.unmeasured > 0) return { verdict: 'PARTIAL', primitivesReady, reason: 'address exposure not fully measured' };
  return { verdict: 'PQC-READY', primitivesReady, reason: 'primitives provisioned and no exposed balance found' };
}

function ensureKeys() {
  loadOrCreateKeypair('kem', 'btc');
  loadOrCreateKeypair('sign', 'btc');
  return status();
}

async function report(opts = {}) {
  const sources = auditSources();
  const audit = await auditAddresses({ ...opts, addresses: opts.addresses || sources.addresses });
  return {
    generatedAt: new Date().toISOString(),
    network: opts.offline ? 'offline' : (opts.api || DEFAULT_API),
    invoices: sources.invoices,
    wallet: sources.wallet,
    audit,
    readiness: readiness(audit),
    recommendations: recommendations(audit),
  };
}

module.exports = {
  // constants / capability
  KEM_ALG, SIG_ALG, SIG_FALLBACK_ALG, KEY_DIR,
  available, status, ensureKeys,
  // hybrid encryption
  hybridEncrypt, hybridDecrypt, sealFile,
  // signatures
  sign, verify,
  // wallet exposure
  classifyAddress, fetchAddressInfo, invoiceAddresses, walletAddresses, auditSources,
  auditAddresses, readiness, recommendations, report,
  // pure internals the probe pins
  _internal: { deriveAesKey, fingerprint, keyPath },
};
