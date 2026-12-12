#!/usr/bin/env node
/**
 * solana-tx-decode — read a list of signatures and say what they actually are.
 *
 * A pasted "recent transactions" feed is unlabelled: it shows an instruction
 * name, a truncated fee payer and a price badge, and none of those say which
 * program ran, which mint moved or whether the row even succeeded. This reads
 * every signature through public `getTransaction` (jsonParsed) and prints the
 * facts the feed leaves out:
 *
 *   - slot, block time, fee, success/err, fee payer and every signer
 *   - the programs actually invoked, with the names we can confirm
 *   - the parsed instruction types (transferChecked, createAccount, ...)
 *   - net token movement per mint and owner (pre/post token balances)
 *   - the fee payer's own SOL delta
 *   - and across the whole set: the accounts every row shares — the market,
 *     vault or token that explains why these rows are a feed at all
 *
 *   node scripts/solana-tx-decode.cjs <sig> [<sig> ...] [--json]
 *   node scripts/solana-tx-decode.cjs --file sigs.txt [--json]
 *
 * Read-only over public data. No key, no wallet, no execution path. A public
 * RPC is rate limited, so signatures are fetched a few at a time with a retry
 * and a short backoff; a row that cannot be read is reported as unread rather
 * than guessed.
 */
'use strict';

const fs = require('fs');

const RPCS = [
  process.env.SOLANA_RPC,
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
  'https://rpc.ankr.com/solana',
].filter(Boolean);

const PROGRAMS = {
  '11111111111111111111111111111111': 'system',
  ComputeBudget111111111111111111111111111111: 'compute-budget',
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'spl-token',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'token-2022',
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'associated-token',
  metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s: 'metaplex-metadata',
  AddressLookupTab1e1111111111111111111111111: 'address-lookup-table',
  EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih: 'phoenix-eternal',
  pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ: 'pump-fee',
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: 'pump-swap-amm',
  '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P': 'pump-fun',
  JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4: 'jupiter-v6',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'whirlpool',
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': 'raydium-amm-v4',
  srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX: 'openbook-v1',
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: 'meteora-dlmm',
};

const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const fileArg = argv.find((a) => a.startsWith('--file='));
const has = (n) => argv.includes(`--${n}`);

let sigs = argv.filter((a) => !a.startsWith('--'));
if (fileArg) {
  sigs = sigs.concat(
    fs.readFileSync(fileArg.split('=').slice(1).join('='), 'utf8')
      .split(/\s+/).map((s) => s.trim()).filter(Boolean),
  );
}
sigs = [...new Set(sigs)];
if (!sigs.length) {
  console.error('usage: node scripts/solana-tx-decode.cjs <sig> [<sig> ...] [--file=sigs.txt] [--json]');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (s, n = 6) => (s ? `${s.slice(0, n)}…${s.slice(-4)}` : '?');
const nameOf = (id) => PROGRAMS[id] || null;

async function rpcOnce(method, params, rpc) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(rpc, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: ctl.signal,
    });
    if (r.status === 429) throw new Error('429');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(j.error.message || 'rpc-error');
    return j.result;
  } finally {
    clearTimeout(t);
  }
}

/** Try each RPC, then back off and try again — a public endpoint throttles. */
async function rpc(method, params) {
  let last = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    for (const url of RPCS) {
      try { return await rpcOnce(method, params, url); } catch (e) { last = e; }
    }
    await sleep(600 * (attempt + 1));
  }
  throw last || new Error('rpc failed');
}

async function getTx(sig) {
  // Ask for version 1: it is a SUPERSET of v0, and a v1 transaction is refused
  // outright by a v0 request (-32015) rather than throttled — so a row that
  // looks unreadable may simply be a newer transaction version. A node that will
  // not serve v1 falls back to v0, which every public endpoint accepts.
  const params = (v) => [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: v }];
  try {
    return await rpc('getTransaction', params(1));
  } catch (e) {
    if (!/version|maxSupported/i.test(String((e && e.message) || e))) throw e;
    return rpc('getTransaction', params(0));
  }
}

function decode(sig, tx) {
  if (!tx) return { sig, unread: true };
  const msg = tx.transaction && tx.transaction.message;
  const meta = tx.meta || {};
  const keys = (msg.accountKeys || []).map((k) => (typeof k === 'string' ? k : k.pubkey));
  const signers = (msg.accountKeys || [])
    .filter((k) => typeof k !== 'string' && k.signer)
    .map((k) => k.pubkey);
  const feePayer = keys[0] || (msg.header && signers[0]) || null;

  const programs = new Set();
  const parsedTypes = [];
  const note = [];

  const walk = (ixs) => {
    for (const ix of ixs || []) {
      if (ix.programId) programs.add(ix.programId);
      if (ix.parsed && ix.parsed.type) parsedTypes.push(ix.parsed.type);
      else if (ix.program === 'spl-token' && ix.parsed && ix.parsed.type) parsedTypes.push(ix.parsed.type);
    }
  };
  walk(msg.instructions);
  for (const inner of meta.innerInstructions || []) walk(inner.instructions);

  // Net token movement per (mint, owner).
  const tok = new Map();
  const addTok = (rows, sign) => {
    for (const b of rows || []) {
      const k = `${b.mint}|${b.owner || '?'}`;
      const cur = tok.get(k) || { mint: b.mint, owner: b.owner || '?', delta: 0, decimals: b.uiTokenAmount && b.uiTokenAmount.decimals };
      cur.delta += sign * Number((b.uiTokenAmount && b.uiTokenAmount.uiAmount) || 0);
      tok.set(k, cur);
    }
  };
  addTok(meta.preTokenBalances, -1);
  addTok(meta.postTokenBalances, 1);
  const tokenMoves = [...tok.values()]
    .filter((v) => Math.abs(v.delta) > 1e-9)
    .map((v) => ({ mint: v.mint, owner: v.owner, delta: v.delta }));

  // Fee payer's own SOL change (lamports → SOL), fee excluded from the reading.
  let solDelta = null;
  if (meta.preBalances && meta.postBalances && meta.preBalances.length) {
    solDelta = (meta.postBalances[0] - meta.preBalances[0]) / 1e9;
  }

  for (const line of meta.logMessages || []) {
    if (/Phoenix|pump|Market Order|position to trader/i.test(line) && note.length < 4) {
      note.push(line.replace(/^Program log: /, ''));
    }
  }

  return {
    sig,
    slot: tx.slot,
    blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null,
    version: tx.version == null ? 0 : tx.version,
    fee: meta.fee,
    ok: !meta.err,
    err: meta.err || null,
    feePayer,
    signers,
    programs: [...programs].map((id) => ({ id, name: nameOf(id) })),
    parsedTypes: [...new Set(parsedTypes)],
    tokenMoves,
    solDelta,
    note,
    allKeys: keys,
  };
}

/** The accounts a feed shares are what the feed IS. */
function commonThread(rows) {
  const ok = rows.filter((r) => !r.unread);
  const counts = new Map();
  for (const r of ok) {
    for (const k of new Set(r.allKeys)) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const n = ok.length;
  const sharedAll = [...counts.entries()].filter(([, c]) => c === n).map(([k]) => k);
  const sharedMost = [...counts.entries()]
    .filter(([, c]) => c > n / 2 && c < n)
    .sort((a, b) => b[1] - a[1])
    .map(([k, c]) => ({ key: k, rows: c }));

  const mints = new Map();
  const progs = new Map();
  const payers = new Map();
  for (const r of ok) {
    for (const m of r.tokenMoves) mints.set(m.mint, (mints.get(m.mint) || 0) + 1);
    for (const p of r.programs) progs.set(p.name || p.id, (progs.get(p.name || p.id) || 0) + 1);
    if (r.feePayer) payers.set(r.feePayer, (payers.get(r.feePayer) || 0) + 1);
  }
  const sortMap = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]);
  return {
    rows: n,
    sharedByEveryRow: sharedAll,
    sharedByMostRows: sharedMost,
    mints: sortMap(mints),
    programs: sortMap(progs),
    feePayers: sortMap(payers),
    distinctPayers: payers.size,
  };
}

(async () => {
  const rows = [];
  const CONC = 3;
  for (let i = 0; i < sigs.length; i += CONC) {
    const batch = sigs.slice(i, i + CONC);
    const got = await Promise.all(batch.map(async (s) => {
      try { return decode(s, await getTx(s)); } catch (e) { return { sig: s, unread: true, error: String(e.message || e) }; }
    }));
    rows.push(...got);
    if (i + CONC < sigs.length) await sleep(250);
  }

  const summary = commonThread(rows);
  if (JSON_OUT) {
    console.log(JSON.stringify({ rows: rows.map(({ allKeys, ...r }) => r), summary }, null, 2));
    return;
  }

  for (const r of rows) {
    if (r.unread) { console.log(`\n✗ ${short(r.sig, 10)}  UNREAD${r.error ? ` — ${r.error}` : ''}`); continue; }
    const status = r.ok ? 'ok' : `FAILED ${JSON.stringify(r.err)}`;
    console.log(`\n● ${short(r.sig, 10)}  slot ${r.slot}  ${r.blockTime}  ${status}  fee ${r.fee}${r.version ? `  v${r.version}` : ''}`);
    console.log(`  payer ${r.feePayer}  signers ${r.signers.length}`);
    console.log(`  programs ${r.programs.map((p) => p.name || `?${short(p.id)}`).join(', ')}`);
    if (r.parsedTypes.length) console.log(`  ix ${r.parsedTypes.join(', ')}`);
    if (r.tokenMoves.length) {
      for (const m of r.tokenMoves.slice(0, 6)) {
        const who = m.owner === r.feePayer ? 'payer' : short(m.owner);
        console.log(`  token ${m.delta > 0 ? '+' : ''}${m.delta}  ${short(m.mint, 8)}  →  ${who}`);
      }
    }
    if (r.solDelta !== null) console.log(`  sol ${r.solDelta > 0 ? '+' : ''}${r.solDelta.toFixed(9)}`);
    for (const n of r.note) console.log(`  log "${n}"`);
  }

  console.log('\n── across the feed ──');
  console.log(`rows ${summary.rows} · distinct fee payers ${summary.distinctPayers}`);
  console.log(`programs: ${summary.programs.map(([k, c]) => `${k}×${c}`).join(', ')}`);
  if (summary.mints.length) console.log(`mints: ${summary.mints.map(([k, c]) => `${short(k, 8)}×${c}`).join(', ')}`);
  if (summary.sharedByEveryRow.length) {
    console.log(`in EVERY row: ${summary.sharedByEveryRow.slice(0, 8).map((k) => short(k, 10)).join(', ')}${summary.sharedByEveryRow.length > 8 ? ` (+${summary.sharedByEveryRow.length - 8})` : ''}`);
  }
  if (summary.sharedByMostRows.length) {
    console.log(`in most rows: ${summary.sharedByMostRows.slice(0, 8).map((s) => `${short(s.key, 10)}×${s.rows}`).join(', ')}`);
  }
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
