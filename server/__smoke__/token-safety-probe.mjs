#!/usr/bin/env node
/* token-safety probe — a verdict is measured from the contract, never guessed.
 *
 * Why this exists: a buyer's money leaves the moment the buy lands, and the
 * only thing that decides whether it can come back is the contract itself.
 * `server/src/tokenSafety.js` reads GoPlus + rugcheck and returns one verdict.
 * This probe pins that verdict against fixtures so a later edit cannot quietly
 * turn a live mint authority into "safe".
 *
 * Every check below is PURE — no network, no live data. Run:
 *   node server/__smoke__/token-safety-probe.mjs
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const safety = require('../src/tokenSafety.js');

let pass = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

const codes = (v) => (v.blockers || []).map((b) => b.code);
const warns = (v) => (v.warnings || []).map((w) => w.code);

// A clean Solana token: no mint authority, no freeze authority, deep liquidity.
const solClean = {
  rugged: false,
  mintAuthority: null,
  freezeAuthority: null,
  score_normalised: 7,
  totalMarketLiquidity: 1038906,
  totalHolders: 2126662,
  risks: [],
  topHolders: [{ pct: 10.4, is_locked: 0 }, { pct: 3.1 }, { pct: 1.2 }],
};

// ---------------------------------------------------------------- solana --
console.log('\nsolana — rugcheck');

{
  const v = safety.assess({ chain: 'solana', rugcheck: solClean });
  check('clean token is not danger', v.verdict === 'safe', v.verdict);
  check('clean token has no blockers', v.blockers.length === 0, JSON.stringify(codes(v)));
  check('score is high for a clean token', v.score >= 90, String(v.score));
}

{
  // rugcheck's own "warn" tier is a real flag, not noise: a live token with
  // mutable metadata can be re-branded after you buy.
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, risks: [{ name: 'Mutable metadata', level: 'warn', description: 'x' }] } });
  check('rugcheck warn tier becomes a CAUTION', v.verdict === 'caution', v.verdict);
  check('rugcheck warn names its code', warns(v).includes('rugcheck-warn'));
  check('rugcheck warn is never a blocker', v.blockers.length === 0);
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, mintAuthority: { owner: 'x' } } });
  check('live mint authority is DANGER', v.verdict === 'danger');
  check('mint authority names its code', codes(v).includes('mint-authority'));
  check('mint authority explains the loss', /mint unlimited supply/.test(v.blockers[0].detail || '') || v.blockers.some((b) => /unlimited/.test(b.detail || '')));
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, freezeAuthority: { owner: 'x' } } });
  check('live freeze authority is DANGER (cannot sell)', v.verdict === 'danger');
  check('freeze authority names its code', codes(v).includes('freeze-authority'));
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, rugged: true } });
  check('rugged token is DANGER', v.verdict === 'danger');
  check('rugged names its code', codes(v).includes('rugged'));
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, topHolders: [{ pct: 60 }, { pct: 2 }] } });
  check('one wallet over 50% is DANGER', v.verdict === 'danger');
  check('holder concentration names its code', codes(v).includes('holder-concentration'));
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, topHolders: [{ pct: 25 }] } });
  check('one wallet 20-50% is a CAUTION, not danger', v.verdict === 'caution', v.verdict);
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, totalMarketLiquidity: 1200 } });
  check('liquidity under $5k is DANGER (cannot exit)', v.verdict === 'danger');
  check('no-liquidity names its code', codes(v).includes('no-liquidity'));
}

{
  // Coverage trap, measured live on USDC 2026-12-05: rugcheck reports
  // `markets: null`, liquidity 0 and holders 0 for a mint it does not index.
  // That zero is "no data", not "no liquidity" — flagging it would call a major
  // token a rug and block a real trade.
  const uncovered = {
    ...solClean, markets: null, totalMarketLiquidity: 0, totalHolders: 0,
    topHolders: [], risks: [], mintAuthority: null, freezeAuthority: null, score_normalised: 1,
  };
  const v = safety.assess({ chain: 'solana', rugcheck: uncovered });
  check('zero coverage is NOT read as zero liquidity', !codes(v).includes('no-liquidity'), JSON.stringify(codes(v)));
  check('zero coverage does not claim a thin holder base', !warns(v).includes('few-holders'), JSON.stringify(warns(v)));
  check('an unindexed token is UNKNOWN-side, never safe', v.verdict !== 'safe', v.verdict);
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, score_normalised: 92 } });
  check('rugcheck score >= 80 is DANGER', v.verdict === 'danger');
  check('risk-score names its code', codes(v).includes('risk-score'));
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: { ...solClean, risks: [{ name: 'Copycat', level: 'danger', description: 'x' }] } });
  check('a rugcheck danger risk is DANGER', v.verdict === 'danger');
}

// ------------------------------------------------------------ goplus solana --
console.log('\ngoplus — solana shape');

{
  const v = safety.assess({
    chain: 'solana',
    goplus: { mintable: { status: '1' }, freezable: { status: '0' }, holder_count: '5000', holders: [{ percent: '0.1040' }] },
  });
  check('goplus mintable status 1 is DANGER', v.verdict === 'danger');
  check('goplus mintable names its code', codes(v).includes('goplus-mintable'));
}

{
  const v = safety.assess({
    chain: 'solana',
    goplus: { mintable: { status: '0' }, freezable: { status: '1' }, holder_count: '5000', holders: [] },
  });
  check('goplus freezable status 1 is DANGER', v.verdict === 'danger');
  check('goplus freezable names its code', codes(v).includes('goplus-freezable'));
}

{
  // The trap: `percent` is a fraction string, so 0.1040 is 10.40 %, not 0.1 %.
  const pct = safety.topHolderPct([{ percent: '0.1040' }], 'goplus');
  check('goplus fraction percent is read as a percent (0.1040 -> 10.4)', Math.abs(pct - 10.4) < 1e-9, String(pct));
}

{
  const pct = safety.topHolderPct([{ percent: '0.65' }], 'goplus');
  check('goplus 0.65 fraction is 65 %', Math.abs(pct - 65) < 1e-9, String(pct));
}

// -------------------------------------------------------------- goplus evm --
console.log('\ngoplus — EVM shape');

const evmClean = {
  is_honeypot: '0', cannot_sell_all: '0', buy_tax: '0', sell_tax: '0',
  is_open_source: '1', is_proxy: '0', is_mintable: '0', holder_count: '909959',
  hidden_owner: '0', can_take_back_ownership: '0', owner_change_balance: '0',
  selfdestruct: '0', transfer_pausable: '0', is_blacklisted: '0',
  lp_holders: [{ percent: '0.40', is_locked: 1 }, { percent: '0.30', is_locked: 1 }],
};
// EVM assessment keys off the absence of the Solana fields, so a bare EVM
// object must have the Solana markers explicitly absent.
const evm = (over) => safety.assess({ chain: 'base', goplus: { ...evmClean, ...over } });

{
  const v = evm({});
  check('clean EVM token is safe', v.verdict === 'safe', v.verdict + ' ' + JSON.stringify(codes(v)) + JSON.stringify(warns(v)));
}

{
  const v = evm({ is_honeypot: '1' });
  check('honeypot is DANGER', v.verdict === 'danger');
  check('honeypot names its code', codes(v).includes('honeypot'));
}

{
  const v = evm({ sell_tax: '15' });
  check('sell tax 15% is DANGER', v.verdict === 'danger');
  check('sell tax names its code', codes(v).includes('sell-tax'));
}

{
  const v = evm({ sell_tax: '7' });
  check('sell tax 7% is a CAUTION, not danger', v.verdict === 'caution', v.verdict);
}

{
  const v = evm({ is_open_source: '0' });
  check('closed source is DANGER', v.verdict === 'danger');
  check('closed source names its code', codes(v).includes('closed-source'));
}

{
  const v = evm({ transfer_pausable: '1' });
  check('pausable transfers is DANGER (selling can be switched off)', v.verdict === 'danger');
}

{
  // LP lock is a WARNING tier, not a blocker. Measured live 2026-12-05: GoPlus
  // reports Uniswap-V3 LP as unlocked because the position is an NFT, so a real
  // Base token with deep liquidity (TOSHI) read "danger" on this alone. A false
  // danger blocks a real trade — the flag still has to be shown, just honestly.
  const v = evm({ lp_holders: [{ percent: '0.95', is_locked: 0 }, { percent: '0.02', is_locked: 1 }] });
  check('unlocked LP over 90% is a CAUTION, not danger', v.verdict === 'caution', v.verdict);
  check('lp-not-locked names its code', warns(v).includes('lp-not-locked'));
  check('lp-not-locked is never a blocker', !codes(v).includes('lp-not-locked'));
}

{
  const v = evm({ lp_holders: [{ percent: '0.95', is_locked: 1 }] });
  check('fully locked LP is not flagged', !codes(v).includes('lp-not-locked'));
}

{
  const v = evm({ is_proxy: '1', is_mintable: '1' });
  check('proxy + mintable are warnings, not danger', v.verdict === 'caution', v.verdict);
}

{
  const v = evm({ hidden_owner: '1' });
  check('hidden owner is DANGER', v.verdict === 'danger');
}

{
  // Renounced-owner trap, measured live on VIRTUAL (Base) 2026-12-05: GoPlus
  // flags hidden_owner and owner_change_balance while owner_address is the zero
  // address. The powers exist in bytecode but no key can call them, so a blanket
  // "danger" would block a real trade. Shown as warnings, never blockers.
  const v = evm({
    hidden_owner: '1', owner_change_balance: '1', is_mintable: '1',
    owner_address: '0x0000000000000000000000000000000000000000',
  });
  check('renounced ownership is not DANGER on capability flags', v.verdict === 'caution', v.verdict);
  check('renounced hidden owner is still reported', warns(v).includes('hidden-owner'));
  check('renounced balance power is still reported', warns(v).includes('owner-change-balance'));
}

{
  // A live owner keeps the same flags at blocker tier — the downgrade is only
  // for a provably empty owner slot.
  const v = evm({ hidden_owner: '1', owner_address: '0x97cf38bb06da57b6418083998b09976ec40a90a3' });
  check('a live owner keeps hidden-owner at DANGER', v.verdict === 'danger', v.verdict);
}

// --------------------------------------------------------------- honesty --
console.log('\nhonesty and shape');

{
  const v = safety.assess({ chain: 'solana' });
  check('no source answering is UNKNOWN, never safe', v.verdict === 'unknown', v.verdict);
  check('unknown says why', /No safety source answered/.test(v.note || ''));
  check('unknown score is still a number', typeof v.score === 'number');
}

{
  const v = safety.assess({ chain: 'solana', rugcheck: solClean });
  check('a safe verdict never says the word "guaranteed"', !/guarantee/i.test(v.note || ''));
  check('a safe verdict still warns it can go to zero', /zero/i.test(v.note || ''));
}

{
  const v = evm({ is_honeypot: '1', sell_tax: '20', hidden_owner: '1', is_open_source: '0' });
  check('many blockers clamp the score to 0', v.score === 0, String(v.score));
  check('every blocker is listed, not just the first', v.blockers.length >= 4, String(v.blockers.length));
}

{
  const v = safety.assess({ chain: 'base', goplus: evmClean });
  check('sources report which one answered', v.sources.some((s) => s.name === 'goplus'));
  check('solana chain is recognised', safety.isSolana('SOL') && safety.isSolana('solana'));
  check('EVM chain map has base=8453', safety.GOPLUS_CHAIN.base === 8453);
}

// ------------------------------------------------------------------ done --
console.log('\n' + (fails.length ? '✗ ' + fails.length + ' failed, ' : '') + pass + ' passed');
if (fails.length) {
  for (const f of fails) console.log('  FAIL: ' + f);
  process.exit(1);
}
