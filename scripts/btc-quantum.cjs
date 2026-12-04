#!/usr/bin/env node
'use strict';
/**
 * btc-quantum.cjs — operator entry point for the post-quantum BTC layer.
 *
 *   node scripts/btc-quantum.cjs status
 *   node scripts/btc-quantum.cjs audit [--offline] [--limit N]
 *   node scripts/btc-quantum.cjs keys                 # provision ML-KEM + ML-DSA keys
 *   node scripts/btc-quantum.cjs seal <file>          # -> <file>.qp (ML-KEM-768 hybrid)
 *   node scripts/btc-quantum.cjs sign <file>          # -> <file>.mldsa.json
 *   node scripts/btc-quantum.cjs verify <file> <sig.json>
 *
 * Never prints key material — only algorithm names and fingerprints.
 */

const path = require('path');
const fs = require('fs');
const q = require(path.join(__dirname, '..', 'server', 'src', 'btcQuantum.js'));

const [, , cmd, ...args] = process.argv;
const flag = (name) => args.includes(name);
const val = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const positional = args.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a));

async function main() {
  if (cmd === 'status') {
    console.log(JSON.stringify({ capabilities: q.available(), keys: q.status().keys, keyDir: q.KEY_DIR }, null, 2));
    return;
  }
  if (cmd === 'keys') {
    console.log(JSON.stringify({ ok: true, keys: q.ensureKeys().keys }, null, 2));
    return;
  }
  if (cmd === 'audit') {
    const offline = flag('--offline');
    const limit = Number(val('--limit', 10)) || 10;
    const sources = q.auditSources();
    const addresses = sources.addresses.slice(0, limit);
    const audit = await q.auditAddresses({ addresses, offline });
    console.log(JSON.stringify({
      invoices: sources.invoices,
      wallet: sources.wallet,
      audited: addresses.length,
      totalAddresses: sources.addresses.length,
      atRiskBtc: audit.atRiskBtc,
      counts: { critical: audit.critical.length, exposedEmpty: audit.exposedEmpty.length, watch: audit.watch.length, clean: audit.clean.length, unmeasured: audit.unmeasured },
      readiness: q.readiness(audit),
      addresses: audit.addresses.map((a) => ({ address: a.address, level: a.level, exposure: a.exposure, balanceSats: a.balanceSats, reuse: a.reuse })),
      recommendations: q.recommendations(audit),
    }, null, 2));
    return;
  }
  if (cmd === 'seal') {
    const src = positional[0];
    if (!src) throw new Error('usage: seal <file>');
    console.log(JSON.stringify(q.sealFile(path.resolve(src)), null, 2));
    return;
  }
  if (cmd === 'sign') {
    const src = positional[0];
    if (!src) throw new Error('usage: sign <file>');
    const abs = path.resolve(src);
    const data = fs.readFileSync(abs);
    const sig = q.sign(data);
    const out = `${abs}.mldsa.json`;
    fs.writeFileSync(out, JSON.stringify({ file: path.basename(abs), sha256: require('crypto').createHash('sha256').update(data).digest('hex'), signedAt: new Date().toISOString(), ...sig }, null, 2), { mode: 0o644 });
    console.log(JSON.stringify({ ok: true, algorithm: sig.algorithm, signatureFile: out }, null, 2));
    return;
  }
  if (cmd === 'verify') {
    const [src, sigFile] = positional;
    if (!src || !sigFile) throw new Error('usage: verify <file> <sig.json>');
    const data = fs.readFileSync(path.resolve(src));
    const rec = JSON.parse(fs.readFileSync(path.resolve(sigFile), 'utf8'));
    const ok = q.verify(data, rec.signature);
    const hashOk = rec.sha256 ? rec.sha256 === require('crypto').createHash('sha256').update(data).digest('hex') : null;
    console.log(JSON.stringify({ ok: ok && hashOk !== false, signatureValid: ok, hashMatches: hashOk, algorithm: rec.algorithm }, null, 2));
    process.exit(ok && hashOk !== false ? 0 : 1);
  }
  console.log(`usage:
  status | keys
  audit [--offline] [--limit N]
  seal <file>
  sign <file>
  verify <file> <sig.json>`);
  process.exit(2);
}

main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
