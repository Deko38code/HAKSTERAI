#!/usr/bin/env node
/**
 * solana-address-trace — what moved in and out of one address, from the chain.
 *
 * `solana-tx-decode.cjs` decodes signatures you already have. This walks an
 * address's own history with `getSignaturesForAddress`, fetches each row with
 * `getTransaction` (jsonParsed) and prints the SOL and SPL token delta the
 * address actually saw, plus the counterparty that moved it.
 *
 *   node scripts/solana-address-trace.cjs <address> [--limit=100] [--pages=1]
 *                                        [--flow=in|out|all] [--mint=<mint>]
 *                                        [--json] [--rpc=<url>]
 *
 * --limit signatures per page (default 100, cap 1000), --pages pages to walk
 * (default 1, newest first, paged with `before`). --flow filters by the
 * address's own direction. --mint keeps only rows where that token moved.
 * --json prints the raw rows with integer amounts untouched; the table view
 * rounds for reading, the JSON is exact.
 *
 * Every figure comes from preBalances/postBalances and
 * preTokenBalances/postTokenBalances for that address. Nothing is estimated,
 * nothing is summed across accounts the address does not own, and a row that
 * could not be read is reported as unread rather than dropped silently.
 *
 * Read-only over public data. No key, no wallet, no execution path.
 */
'use strict';

const RPC = (() => {
  const a = process.argv.slice(2).find((x) => x.startsWith('--rpc='));
  return (a && a.slice(6)) || process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com';
})();

const argv = process.argv.slice(2);
const ADDR = argv.find((x) => !x.startsWith('--'));
const flag = (n, d) => {
  const hit = argv.find((x) => x.startsWith(`--${n}=`));
  return hit ? hit.split('=').slice(1).join('=') : d;
};
const JSON_OUT = argv.includes('--json');
const FLOW = String(flag('flow', 'all')).toLowerCase();
const MINT = flag('mint', null);
const LIMIT = Math.max(1, Math.min(1000, Number(flag('limit', '100')) || 100));
const PAGES = Math.max(1, Math.min(20, Number(flag('pages', '1')) || 1));

if (!ADDR) {
  console.error('usage: node scripts/solana-address-trace.cjs <address> [--limit=100] [--pages=1] [--flow=in|out|all] [--mint=<mint>] [--json] [--rpc=<url>]');
  process.exit(2);
}
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ADDR)) {
  console.error(`not a base58 address: ${ADDR}`);
  process.exit(2);
}

process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(0); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const short = (s) => (s && s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s || '—');

/** One RPC call. Retries a throttle with backoff instead of failing the row. */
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
    if (r.status === 429 || r.status === 403) {
      if (attempt < 3) {
        await sleep([1200, 2600, 5200][attempt]);
        return rpc(method, params, attempt + 1);
      }
      throw new Error(`HTTP ${r.status} (throttled after 3 retries)`);
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) {
      const msg = j.error.message || 'rpc error';
      if (/too many requests|rate limit/i.test(msg) && attempt < 3) {
        await sleep([1200, 2600, 5200][attempt]);
        return rpc(method, params, attempt + 1);
      }
      throw new Error(msg);
    }
    return j.result;
  } finally {
    clearTimeout(t);
  }
}

/** message.accountKeys + loadedAddresses, as one ordered key list. */
function keyList(tx) {
  const m = (tx && tx.transaction && tx.transaction.message) || {};
  const base = (m.accountKeys || []).map((k) => (typeof k === 'string' ? k : k.pubkey));
  const l = (tx.meta && tx.meta.loadedAddresses) || {};
  return base.concat(l.writable || [], l.readonly || []);
}

function addTo(map, mint, dec, amt) {
  const cur = map.get(mint) || { mint, decimals: dec, amount: 0 };
  cur.amount += amt;
  map.set(mint, cur);
}

/** The address's own token delta, per mint, from the token balance pairs. */
function tokenDelta(meta, owner) {
  const pre = new Map();
  const post = new Map();
  for (const b of meta.preTokenBalances || []) {
    if (b.owner === owner) addTo(pre, b.mint, b.uiTokenAmount?.decimals ?? 0, Number(b.uiTokenAmount?.amount || 0));
  }
  for (const b of meta.postTokenBalances || []) {
    if (b.owner === owner) addTo(post, b.mint, b.uiTokenAmount?.decimals ?? 0, Number(b.uiTokenAmount?.amount || 0));
  }
  const mints = new Set([...pre.keys(), ...post.keys()]);
  const out = [];
  for (const m of mints) {
    const a = pre.get(m);
    const b = post.get(m);
    const dec = (b && b.decimals) ?? (a && a.decimals) ?? 0;
    const delta = (b ? b.amount : 0) - (a ? a.amount : 0);
    if (delta !== 0) out.push({ mint: m, decimals: dec, amount: String(delta) });
  }
  return out;
}

/** Biggest opposite-side balance move in the same transaction. */
function counterparty(keys, pre, post, selfIdx) {
  const self = (post[selfIdx] || 0) - (pre[selfIdx] || 0);
  let best = null;
  let bestAbs = 0;
  for (let i = 0; i < keys.length; i++) {
    if (i === selfIdx) continue;
    const d = (post[i] || 0) - (pre[i] || 0);
    if (d === 0) continue;
    if (self !== 0 && Math.sign(d) === Math.sign(self)) continue;
    if (Math.abs(d) > bestAbs) { bestAbs = Math.abs(d); best = { key: keys[i], lamports: d }; }
  }
  return best;
}

async function page(before) {
  const opts = { limit: LIMIT };
  if (before) opts.before = before;
  return rpc('getSignaturesForAddress', [ADDR, opts]);
}

(async () => {
  const rows = [];
  let before = null;
  let scanned = 0;
  let oldestSeen = null;

  for (let p = 0; p < PAGES; p++) {
    let sigs;
    try {
      sigs = await page(before);
    } catch (e) {
      console.error(`page ${p + 1} failed: ${e.message}`);
      break;
    }
    if (!Array.isArray(sigs) || !sigs.length) break;
    oldestSeen = sigs[sigs.length - 1].signature;
    before = sigs[sigs.length - 1].signature;

    for (const s of sigs) {
      scanned++;
      if (s.err) { rows.push({ signature: s.signature, blockTime: s.blockTime, unread: 'failed on chain', err: s.err }); continue; }
      let tx;
      try {
        tx = await rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
      } catch (e) {
        rows.push({ signature: s.signature, blockTime: s.blockTime, unread: e.message });
        await sleep(250);
        continue;
      }
      if (!tx || !tx.meta) { rows.push({ signature: s.signature, blockTime: s.blockTime, unread: 'no meta' }); continue; }

      const keys = keyList(tx);
      const idx = keys.indexOf(ADDR);
      const meta = tx.meta;
      const pre = meta.preBalances || [];
      const post = meta.postBalances || [];
      const lamports = idx >= 0 ? (post[idx] || 0) - (pre[idx] || 0) : 0;
      const cp = idx >= 0 ? counterparty(keys, pre, post, idx) : null;
      const tokens = tokenDelta(meta, ADDR);
      const feePayer = keys[0] === ADDR;
      const isFeeOnly = lamports < 0 && cp === null && Math.abs(lamports) <= (meta.fee || 0);

      rows.push({
        signature: s.signature,
        blockTime: s.blockTime || tx.blockTime || null,
        slot: s.slot ?? tx.slot ?? null,
        lamports,
        sol: lamports / 1e9,
        dir: lamports > 0 ? 'in' : lamports < 0 ? 'out' : 'none',
        feePayer,
        feeOnly: isFeeOnly,
        counterparty: cp ? { address: cp.key, lamports: cp.lamports, sol: cp.lamports / 1e9 } : null,
        tokens,
        fee: meta.fee ?? null,
        err: null,
      });
      await sleep(140); // stay under the public endpoint's burst limit
    }
    if (sigs.length < LIMIT) break;
  }

  // Filters
  let kept = rows.filter((r) => !r.unread);
  if (FLOW === 'in') kept = kept.filter((r) => r.dir === 'in');
  else if (FLOW === 'out') kept = kept.filter((r) => r.dir === 'out');
  if (MINT) kept = kept.filter((r) => (r.tokens || []).some((t) => t.mint === MINT));

  // Summary — the address's own flows only
  const solIn = kept.filter((r) => r.lamports > 0).reduce((a, r) => a + r.lamports, 0);
  const solOut = kept.filter((r) => r.lamports < 0).reduce((a, r) => a + r.lamports, 0);
  const byCp = new Map();
  for (const r of kept) {
    if (!r.counterparty || r.feeOnly) continue;
    const k = r.counterparty.address;
    const cur = byCp.get(k) || { address: k, rows: 0, sol: 0 };
    cur.rows += 1;
    cur.sol += r.counterparty.sol;
    byCp.set(k, cur);
  }
  const tops = [...byCp.values()].sort((a, b) => Math.abs(b.sol) - Math.abs(a.sol)).slice(0, 10);
  const tokenTotals = new Map();
  for (const r of kept) {
    for (const t of r.tokens || []) {
      if (MINT && t.mint !== MINT) continue;
      const cur = tokenTotals.get(t.mint) || { mint: t.mint, decimals: t.decimals, amount: 0 };
      cur.amount += Number(t.amount);
      tokenTotals.set(t.mint, cur);
    }
  }
  const summary = {
    address: ADDR,
    at: nowIso(),
    rpc: RPC,
    scanned,
    oldestSeen,
    read: rows.length - rows.filter((r) => r.unread).length,
    unread: rows.filter((r) => r.unread).length,
    kept: kept.length,
    filter: { flow: FLOW, mint: MINT || null },
    solIn: solIn / 1e9,
    solOut: solOut / 1e9,
    solNet: (solIn + solOut) / 1e9,
    topCounterparties: tops,
    tokenTotals: [...tokenTotals.values()],
  };

  if (JSON_OUT) {
    console.log(JSON.stringify({ summary, rows: kept, unread: rows.filter((r) => r.unread) }, null, 2));
    return;
  }

  const fmt = (n, d = 6) => (Math.abs(n) >= 1 ? n.toFixed(d) : n.toExponential(4));
  console.log(`\n${ADDR}  ·  ${scanned} signature(s) scanned, ${summary.read} read, ${summary.unread} unread`);
  console.log(`${summary.kept} row(s) after filter (flow=${FLOW}${MINT ? `, mint=${MINT}` : ''})\n`);
  console.log('time (UTC)            dir      sol           counterparty      tokens                    tx');
  for (const r of kept.slice(0, 60)) {
    const t = r.blockTime ? new Date(r.blockTime * 1000).toISOString().replace('T', ' ').replace('.000Z', 'Z') : '—';
    const dir = r.feeOnly ? 'fee' : r.dir === 'in' ? '← in' : r.dir === 'out' ? '→ out' : '·';
    const cp = r.counterparty ? short(r.counterparty.address) : '—';
    const tok = (r.tokens || []).length
      ? r.tokens.map((x) => `${(Number(x.amount) / 10 ** x.decimals).toFixed(4)} ${short(x.mint)}`).join(' ')
      : '—';
    console.log(
      `${t.replace('Z', '')}  ${dir.padEnd(6)} ${String(r.sol === 0 ? '—' : fmt(r.sol)).padStart(13)}  ${cp.padEnd(16)}  ${tok.padEnd(26)}  ${short(r.signature)}`
    );
  }
  if (kept.length > 60) console.log(`… ${kept.length - 60} more row(s), use --json for all`);
  if (!kept.length) console.log('(no rows matched the filter)');

  console.log(`\nSOL  in ${fmt(summary.solIn, 9)}   out ${fmt(Math.abs(summary.solOut), 9)}   net ${fmt(summary.solNet, 9)}`);
  if (summary.tokenTotals.length) {
    console.log('token totals (net over the rows above):');
    for (const t of summary.tokenTotals) console.log(`  ${(t.amount / 10 ** t.decimals).toFixed(6)}  ${t.mint}`);
  }
  if (tops.length) {
    console.log('top counterparties by |SOL|:');
    for (const c of tops) console.log(`  ${c.address}  ${c.rows} row(s)  ${fmt(c.sol)} SOL`);
  }
  if (summary.unread) {
    console.log(`\n${summary.unread} row(s) could not be read (throttled or no meta) — reported, not dropped.`);
  }
  console.log('');
})().catch((e) => { console.error(`trace failed: ${e.message}`); process.exit(1); });
