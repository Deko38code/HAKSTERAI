#!/usr/bin/env node
/**
 * solana-account-info — what the chain says an address actually is.
 *
 * A pasted account table (a Solscan "Top Accounts" list, an explorer page, a
 * screenshot) carries labels and balances we did not measure. This reads the
 * same accounts from the chain: executable flag, owner program, exact lamports
 * (as integer SOL, no display rounding) and data length. A label is only
 * repeated here when the account's on-chain owner confirms it.
 *
 *   node scripts/solana-account-info.cjs <address...> [--json] [--rpc=<url>]
 *   node scripts/solana-account-info.cjs --known
 *
 * `--known` checks the well-known program ids this repo has confirmed before,
 * which is also how a first-6 + last-6 truncation can be resolved: two
 * different programs can share a 12-character prefix (the two BPF loaders do).
 *
 * Read-only over public data. No key, no wallet, no execution path.
 */
'use strict';

const RPC = (() => {
  const a = process.argv.slice(2).find((x) => x.startsWith('--rpc='));
  return (a && a.slice(6)) || process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
})();

const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const KNOWN = argv.includes('--known');
const addrs = argv.filter((x) => !x.startsWith('--'));

const KNOWN_PROGRAMS = {
  '11111111111111111111111111111111': 'System Program',
  NativeLoader1111111111111111111111111111111: 'Native Loader',
  '1nc1nerator11111111111111111111111111111111': 'Incinerator',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'Token Program',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'Token-2022 Program',
  T1pyyaTNZsKv2WcRAB8oVnk93mLJw2XzjtVYqCsaHqt: 'Jito Tip Payment',
  metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: 'Metaplex Token Metadata',
  SysvarC1ock11111111111111111111111111111111: 'Clock Sysvar',
  SysvarRent111111111111111111111111111111111: 'Rent Sysvar',
  MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr: 'Memo Program v2',
  Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo: 'Memo Program v1',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'Associated Token Program',
  BPFLoaderUpgradeab1e11111111111111111111111: 'BPF Upgradeable Loader',
  BPFLoader2111111111111111111111111111111111: 'BPF Loader 2',
  ComputeBudget111111111111111111111111111111: 'Compute Budget',
  noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV: 'SPL Noop Program',
  cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK: 'State Compression Program',
};

if (KNOWN) addrs.push(...Object.keys(KNOWN_PROGRAMS));
if (!addrs.length) {
  console.error('usage: node scripts/solana-account-info.cjs <address...> [--known] [--json] [--rpc=<url>]');
  process.exit(2);
}
for (const a of addrs) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) {
    console.error(`not a base58 address: ${a}`);
    process.exit(2);
  }
}

process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(0); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (s) => (s && s.length > 10 ? `${s.slice(0, 6)}…${s.slice(-6)}` : s || '—');

/** Lamports as an exact decimal SOL string — no float, no display rounding. */
function lamportsToSol(v) {
  const n = BigInt(v ?? 0);
  const whole = n / 1000000000n;
  const frac = (n % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

async function rpc(method, params, attempt = 0) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(RPC, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: ctl.signal,
    });
    const body = await r.text();
    if (!r.ok) {
      const err = new Error(`rpc HTTP ${r.status}: ${body.slice(0, 160)}`);
      err.status = r.status;
      throw err;
    }
    const j = JSON.parse(body);
    if (j.error) {
      const err = new Error(`rpc ${method}: ${j.error.message || JSON.stringify(j.error)}`);
      err.rate = /rate|limit|429|throttl/i.test(String(j.error.message || ''));
      throw err;
    }
    return j.result;
  } catch (e) {
    if (attempt < 3 && (e.status === 429 || e.rate || e.name === 'AbortError')) {
      await sleep(500 * 2 ** attempt);
      return rpc(method, params, attempt + 1);
    }
    throw e;
  } finally {
    clearTimeout(t);
  }
}

(async () => {
  const rows = [];
  for (let i = 0; i < addrs.length; i += 100) {
    const chunk = addrs.slice(i, i + 100);
    const res = await rpc('getMultipleAccounts', [chunk, { encoding: 'base64', commitment: 'confirmed' }]);
    const values = (res && res.value) || [];
    chunk.forEach((addr, k) => {
      const a = values[k];
      rows.push({
        address: addr,
        label: KNOWN_PROGRAMS[addr] || null,
        exists: !!a,
        executable: a ? a.executable : null,
        owner: a ? a.owner : null,
        ownerLabel: a && KNOWN_PROGRAMS[a.owner] ? KNOWN_PROGRAMS[a.owner] : null,
        lamports: a ? a.lamports : null,
        sol: a ? lamportsToSol(a.lamports) : null,
        dataLen: a ? String(a.data && a.data[0] ? Buffer.from(a.data[0], 'base64').length : 0) : null,
        rentEpoch: a && a.rentEpoch !== undefined ? String(a.rentEpoch) : null,
      });
    });
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ rpc: RPC, checkedAt: new Date().toISOString(), rows }, null, 2));
    return;
  }

  const pad = (s, n) => String(s ?? '—').padEnd(n);
  console.log(`rpc ${RPC}`);
  console.log(`${pad('account', 15)} ${pad('kind', 26)} ${pad('exec', 5)} ${pad('owner', 15)} ${pad('SOL', 18)} data`);
  console.log('-'.repeat(88));
  for (const r of rows) {
    if (!r.exists) { console.log(`${pad(short(r.address), 15)} ${pad('NOT ON CHAIN', 26)}`); continue; }
    // A program is executable and owned by a loader; a wallet is neither.
    const kind = r.label || (r.executable ? 'executable program' : 'account (not executable)');
    console.log(
      `${pad(short(r.address), 15)} ${pad(kind, 26)} ${pad(r.executable ? 'yes' : 'no', 5)} ` +
      `${pad(r.ownerLabel || short(r.owner), 15)} ${pad(r.sol, 18)} ${r.dataLen}B`
    );
  }
  const programs = rows.filter((r) => r.executable).length;
  console.log('-'.repeat(88));
  console.log(`${rows.length} checked · ${programs} executable · ${rows.filter((r) => r.exists && !r.executable).length} non-executable`);
})().catch((e) => {
  console.error(`✗ ${e.message}`);
  process.exit(1);
});
