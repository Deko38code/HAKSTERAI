'use strict';
/**
 * btc-hd-probe.mjs — proves btcHd.js derives the correct addresses before any
 * invoice can ever use it. Pinned to the official BIP84 test vector: if this
 * fails, a customer's BTC payment would go to the wrong address, so it must
 * fail loudly and block the build.
 */
const m = await import('../src/btcHd.js');
const hd = m.default || m;
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};

// BIP84 test vector (mnemonic "abandon … about"), account 0 = m/84'/0'/0'
const ZPUB = 'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';

let acct;
try { acct = hd.parseExtendedPublicKey(ZPUB); } catch (e) { console.log('parse threw:', e.message); }
ok('parses the BIP84 account zpub', !!acct);
ok('zpub is native segwit on mainnet', acct && acct.type === 'p2wpkh' && acct.network === 'mainnet', acct && `${acct.type}/${acct.network}`);
ok('depth is 3 (m/84\'/0\'/0\')', acct && acct.depth === 3, acct && String(acct.depth));

const a00 = hd.deriveAddress(ZPUB, 0, 0);
const a01 = hd.deriveAddress(ZPUB, 0, 1);
ok('m/84\'/0\'/0\'/0/0 → bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
  a00.address === 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', a00.address);
ok('m/84\'/0\'/0\'/0/1 → bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g',
  a01.address === 'bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g', a01.address);
ok('change-chain address differs from receive-chain', hd.deriveAddress(ZPUB, 1, 0).address !== a00.address);

// Determinism: same inputs, same address every time.
ok('derivation is deterministic', hd.deriveAddress(ZPUB, 0, 0).address === a00.address);

// Round-trip a derived extended key back through the parser.
let round;
try { round = hd.parseExtendedPublicKey(a00.extended); } catch (e) { console.log('roundtrip threw:', e.message); }
ok('a derived child serialises and re-parses', !!round && round.childNumber === 0 && round.depth === acct.depth + 2, round && `d${round.depth} i${round.childNumber}`);

// A hardened index cannot be derived from a public key — must refuse, not guess.
let hardenedRefused = false;
try { hd.deriveChildPublic(acct, 0x80000000); } catch (_) { hardenedRefused = true; }
ok('hardened index is refused from a public key', hardenedRefused);

// A legacy xpub (BIP44) yields a mainnet P2PKH address (starts with 1).
const XPUB = 'xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj';
const legacy = hd.deriveAddress(XPUB, 0, 0);
ok('legacy xpub → P2PKH mainnet address (1…)', /^1[1-9A-HJ-NP-Za-km-z]{25,34}$/.test(legacy.address), legacy.address);

console.log(`\n${fail === 0 ? '✅' : '❌'} btc-hd-probe: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
