import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const wallet = require('../src/wallet.js');
const source = readFileSync(new URL('../src/wallet.js', import.meta.url), 'utf8');
let failures = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL - ${name}: ${error.message}`);
  }
}

function asyncCheck(name, fn) {
  return Promise.resolve().then(fn).then(
    () => console.log(`ok - ${name}`),
    (error) => { failures += 1; console.log(`FAIL - ${name}: ${error.message}`); }
  );
}

check('chains has expected keys and order', () => {
  assert.deepEqual(wallet.chains().map((chain) => chain.key), ['ethereum', 'base', 'bsc', 'arbitrum', 'polygon']);
  assert.equal(wallet.chains().length, 5);
});
check('normalizeAddress accepts and lowercases address', () => {
  assert.equal(wallet.normalizeAddress('0x00000000219ab540356cBB839Cbe05303d7705Fa'), '0x00000000219ab540356cbb839cbe05303d7705fa');
});
check('normalizeAddress rejects malformed addresses', () => {
  assert.throws(() => wallet.normalizeAddress('not-an-address'), /invalid address/);
  assert.throws(() => wallet.normalizeAddress(`0x${'1'.repeat(39)}`), /invalid address/);
  assert.throws(() => wallet.normalizeAddress(`0x${'1'.repeat(41)}`), /invalid address/);
});
check('formatUnits formats integer, fractional, and zero amounts', () => {
  assert.equal(wallet.formatUnits(1000000000000000000n, 18), '1');
  assert.equal(wallet.formatUnits(1500000n, 6), '1.5');
  assert.equal(wallet.formatUnits(0n, 18), '0');
});
check('wallet source excludes prohibited terms', () => {
  for (const term of ['eth_sendTransaction', 'eth_sign', 'personal_sign', 'privateKey', 'mnemonic']) assert.equal(source.includes(term), false, `found ${term}`);
});
check('module exports required functions', () => {
  for (const name of ['chains', 'chainInfo', 'normalizeAddress', 'formatUnits', 'nativeBalance', 'tokenBalances', 'summary']) assert.equal(typeof wallet[name], 'function', `${name} missing`);
});

await asyncCheck('live Ethereum native balance', async () => {
  try {
    const balance = await wallet.nativeBalance('ethereum', '0x00000000219ab540356cBB839Cbe05303d7705Fa');
    assert.match(balance.formatted, /^\d+(?:\.\d+)?$/);
    console.log(`PASS - live balance: ${balance.formatted} ${balance.symbol}`);
  } catch (error) {
    if (error.name === 'AbortError' || error instanceof TypeError || /fetch|network|timeout|aborted|HTTP/i.test(error.message)) {
      console.log('SKIP (offline) - live Ethereum native balance');
      return;
    }
    throw error;
  }
});

if (failures > 0) process.exitCode = 1;
