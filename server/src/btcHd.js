'use strict';
/**
 * btcHd.js — deterministic Bitcoin receive-address derivation from an extended
 * public key (xpub / ypub / zpub), with no third-party dependency.
 *
 * Owner (2026-11-30): a real BTC payments system, not a mock. The hosted
 * providers (BTCPay / Coinbase Commerce / OpenNode) need a merchant account and
 * keys the owner supplies. This module is the self-custody option: give the
 * server an account-level extended PUBLIC key and it can generate a fresh
 * receive address per invoice — it never sees a private key, so it can never
 * move funds.
 *
 * Implements only what a *watch-only* wallet needs:
 *   - BIP32 non-hardened public child derivation (CKDpub)
 *   - secp256k1 point arithmetic (add / scalar-mul / compress)
 *   - address encoding for P2PKH, P2SH-P2WPKH and P2WPKH (bech32)
 *
 * Proven against the official BIP84 test vector in
 * server/__smoke__/btc-hd-probe.mjs (mnemonic "abandon … about", zpub
 * 0/0 → bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu). If this module drifts,
 * that probe fails — a wrong address would send a customer's payment nowhere.
 */

const crypto = require('crypto');

// ── secp256k1 curve constants ────────────────────────────────────────────────
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const Gx = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const Gy = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const G = { x: Gx, y: Gy };

function mod(a, m = P) { const r = a % m; return r >= 0n ? r : r + m; }

function inv(a, m = P) {
  let [old_r, r] = [mod(a, m), m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const q = old_r / r;
    [old_r, r] = [r, old_r - q * r];
    [old_s, s] = [s, old_s - q * s];
  }
  if (old_r !== 1n) throw new Error('no inverse');
  return mod(old_s, m);
}

// Affine point addition. Returns null for the point at infinity.
function pointAdd(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x) {
    if (mod(a.y + b.y) === 0n) return null; // a = -b
    // a = b → tangent
    const m = mod(3n * a.x * a.x * inv(2n * a.y));
    const x = mod(m * m - 2n * a.x);
    const y = mod(m * (a.x - x) - a.y);
    return { x, y };
  }
  const m = mod((b.y - a.y) * inv(b.x - a.x));
  const x = mod(m * m - a.x - b.x);
  const y = mod(m * (a.x - x) - a.y);
  return { x, y };
}

// Scalar multiplication, double-and-add (constant-ish, adequate for watch-only).
function pointMul(k, pt) {
  let n = mod(k, N);
  let result = null;
  let addend = pt;
  while (n > 0n) {
    if (n & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    n >>= 1n;
  }
  return result;
}

function pointMulG(k) { return pointMul(k, G); }

// 33-byte compressed SEC encoding of a point.
function compressPoint(pt) {
  const prefix = (pt.y & 1n) === 1n ? 0x03 : 0x02;
  const xb = Buffer.from(pt.x.toString(16).padStart(64, '0'), 'hex');
  return Buffer.concat([Buffer.from([prefix]), xb]);
}

// Decompress a 33-byte compressed SEC public key into an affine point.
function decompressPoint(buf) {
  if (!Buffer.isBuffer(buf) || buf.length !== 33) throw new Error('pubkey must be 33 bytes');
  const prefix = buf[0];
  if (prefix !== 0x02 && prefix !== 0x03) throw new Error('bad pubkey prefix');
  const x = BigInt('0x' + buf.slice(1).toString('hex'));
  if (x >= P) throw new Error('x out of field');
  const alpha = mod(x * x * x + 7n);
  let y = modPow(alpha, (P + 1n) / 4n, P);
  if (mod(y * y) !== alpha) throw new Error('point not on curve');
  if ((y & 1n) !== BigInt(prefix & 1)) y = mod(P - y);
  return { x, y };
}

function modPow(base, exp, m) {
  let r = 1n; base = mod(base, m);
  while (exp > 0n) {
    if (exp & 1n) r = mod(r * base, m);
    base = mod(base * base, m);
    exp >>= 1n;
  }
  return r;
}

// ── hashing ──────────────────────────────────────────────────────────────────
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest(); }
function sha256d(buf) { return sha256(sha256(buf)); }
function hmacSha512(key, data) { return crypto.createHmac('sha512', key).update(data).digest(); }

let _ripemd160Available = null;
function ripemd160(buf) {
  if (_ripemd160Available === null) {
    try { crypto.createHash('ripemd160').update('').digest(); _ripemd160Available = true; }
    catch (_) { _ripemd160Available = false; }
  }
  if (!_ripemd160Available) throw new Error('ripemd160 unavailable in this OpenSSL build');
  return crypto.createHash('ripemd160').update(buf).digest();
}
function hash160(buf) { return ripemd160(sha256(buf)); }

// ── Base58Check ──────────────────────────────────────────────────────────────
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Encode(buf) {
  let num = 0n;
  for (const b of buf) num = num * 256n + BigInt(b);
  let out = '';
  while (num > 0n) { out = B58[Number(num % 58n)] + out; num /= 58n; }
  for (let i = 0; i < buf.length && buf[i] === 0; i++) out = '1' + out;
  return out;
}
function base58Decode(str) {
  let num = 0n;
  for (const ch of str) {
    const idx = B58.indexOf(ch);
    if (idx === -1) throw new Error('invalid base58');
    num = num * 58n + BigInt(idx);
  }
  let hex = num === 0n ? '' : num.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  let buf = Buffer.from(hex, 'hex');
  let pad = 0;
  for (let i = 0; i < str.length && str[i] === '1'; i++) pad++;
  if (pad) buf = Buffer.concat([Buffer.alloc(pad), buf]);
  return buf;
}
function base58CheckEncode(payload) {
  return base58Encode(Buffer.concat([payload, sha256d(payload).slice(0, 4)]));
}
function base58CheckDecode(str) {
  const raw = base58Decode(str);
  const body = raw.slice(0, raw.length - 4);
  const check = raw.slice(raw.length - 4);
  if (!sha256d(body).slice(0, 4).equals(check)) throw new Error('bad checksum');
  return body;
}

// ── bech32 (BIP173) ──────────────────────────────────────────────────────────
const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function bech32Polymod(values) {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= gen[i];
  }
  return chk;
}
function bech32HrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}
function bech32CreateChecksum(hrp, data) {
  const values = bech32HrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0]);
  const polymod = bech32Polymod(values) ^ 1;
  const out = [];
  for (let i = 0; i < 6; i++) out.push((polymod >>> (5 * (5 - i))) & 31);
  return out;
}
function convertBits(data, fromBits, toBits, pad) {
  let acc = 0, bits = 0;
  const out = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    if (value < 0 || (value >> fromBits)) throw new Error('invalid data');
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) { bits -= toBits; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits) out.push((acc << (toBits - bits)) & maxv); }
  else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv)) throw new Error('invalid padding');
  return out;
}
function segwitEncode(hrp, witver, program) {
  const data = [witver].concat(convertBits(program, 8, 5, true));
  const combined = data.concat(bech32CreateChecksum(hrp, data));
  return hrp + '1' + combined.map((d) => BECH32[d]).join('');
}

// ── BIP32 extended key ───────────────────────────────────────────────────────
// Version bytes → script type + network. Only the versions we can encode are
// accepted; anything else throws rather than guessing a wrong address format.
const VERSIONS = {
  0x0488b21e: { type: 'p2pkh', network: 'mainnet' },   // xpub
  0x049d7cb2: { type: 'p2wpkh-p2sh', network: 'mainnet' }, // ypub
  0x04b24746: { type: 'p2wpkh', network: 'mainnet' },  // zpub
  0x043587cf: { type: 'p2pkh', network: 'testnet' },   // tpub
  0x044a5262: { type: 'p2wpkh-p2sh', network: 'testnet' }, // upub
  0x045f1cf6: { type: 'p2wpkh', network: 'testnet' },  // vpub
};

function parseExtendedPublicKey(xpub) {
  const raw = base58CheckDecode(String(xpub || '').trim());
  if (raw.length !== 78) throw new Error('extended key must be 78 bytes');
  const version = raw.readUInt32BE(0);
  const meta = VERSIONS[version];
  if (!meta) throw new Error(`unsupported extended key version 0x${version.toString(16)}`);
  const depth = raw[4];
  const parentFingerprint = raw.readUInt32BE(5);
  const childNumber = raw.readUInt32BE(9);
  const chainCode = raw.slice(13, 45);
  const keyData = raw.slice(45, 78);
  if (keyData[0] !== 0x02 && keyData[0] !== 0x03) throw new Error('not a public extended key');
  return { version, depth, parentFingerprint, childNumber, chainCode, publicKey: keyData, ...meta };
}

// BIP32 CKDpub: derive a non-hardened child of a public extended key.
function deriveChildPublic(parent, index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= 0x80000000) throw new Error('index must be 0..2^31-1 (hardened derivation needs the private key)');
  const data = Buffer.concat([
    parent.publicKey,
    Buffer.from([(i >>> 24) & 0xff, (i >>> 16) & 0xff, (i >>> 8) & 0xff, i & 0xff]),
  ]);
  const I = hmacSha512(parent.chainCode, data);
  const IL = BigInt('0x' + I.slice(0, 32).toString('hex'));
  if (IL === 0n || IL >= N) throw new Error('invalid child key — try the next index');
  const parentPoint = decompressPoint(parent.publicKey);
  const childPoint = pointAdd(pointMulG(IL), parentPoint);
  if (!childPoint) throw new Error('child key is infinity — try the next index');
  return {
    version: parent.version,
    depth: ((parent.depth + 1) & 0xff),
    parentFingerprint: parent.parentFingerprint,
    childNumber: i,
    chainCode: I.slice(32, 64),
    publicKey: compressPoint(childPoint),
    type: parent.type,
    network: parent.network,
  };
}

// Encode an extended public key back to its base58 form (used to persist the
// derived chain position so a restart does not reuse an address).
function serializeExtendedPublicKey(ext) {
  const buf = Buffer.alloc(78);
  buf.writeUInt32BE(ext.version, 0);
  buf[4] = ext.depth;
  buf.writeUInt32BE(ext.parentFingerprint >>> 0, 5);
  buf.writeUInt32BE(ext.childNumber >>> 0, 9);
  ext.chainCode.copy(buf, 13);
  ext.publicKey.copy(buf, 45);
  return base58CheckEncode(buf);
}

// ── address encoding ─────────────────────────────────────────────────────────
function encodeAddress(publicKey, type, network) {
  const h160 = hash160(publicKey);
  if (type === 'p2wpkh') {
    return segwitEncode(network === 'testnet' ? 'tb' : 'bc', 0, h160);
  }
  if (type === 'p2wpkh-p2sh') {
    const redeem = Buffer.concat([Buffer.from([0x00, 0x14]), h160]);
    const version = network === 'testnet' ? 0xc4 : 0x05;
    return base58CheckEncode(Buffer.concat([Buffer.from([version]), hash160(redeem)]));
  }
  const version = network === 'testnet' ? 0x6f : 0x00;
  return base58CheckEncode(Buffer.concat([Buffer.from([version]), h160]));
}

/**
 * Derive a receive address at change/index from an account-level extended public
 * key (the m/…'/0' key — the same string a wallet shows as "account xpub").
 * Returns { address, path, publicKey, extended } so the caller can persist the
 * derived child and never hand out the same address twice.
 */
function deriveAddress(accountXpub, change, index) {
  const account = parseExtendedPublicKey(accountXpub);
  const changeKey = deriveChildPublic(account, Number(change) || 0);
  const addrKey = deriveChildPublic(changeKey, Number(index));
  const address = encodeAddress(addrKey.publicKey, addrKey.type, addrKey.network);
  return {
    address,
    network: addrKey.network,
    type: addrKey.type,
    path: `${change}/${index}`,
    publicKey: addrKey.publicKey.toString('hex'),
    extended: serializeExtendedPublicKey(addrKey),
  };
}

module.exports = {
  parseExtendedPublicKey,
  deriveChildPublic,
  serializeExtendedPublicKey,
  deriveAddress,
  encodeAddress,
  // exposed for the probe only
  _internal: { sha256d, hash160, segwitEncode, base58CheckEncode, compressPoint, decompressPoint },
};
