#!/usr/bin/env node
'use strict';
/*
 * btc-harvest.cjs — "is there free / claimable / unspent BTC or crypto money on the table?"
 *
 * Read-only over PUBLIC endpoints. No keys, no signing, no orders, no wallets it can touch.
 * Writes only outputs/btc-harvest-<date>.md and server/data/btc-harvest/items.jsonl.
 *
 * WHAT THIS DOES     finds *publicly claimable* opportunities:
 *                     - whale flow + fee market (what the chain is paying right now)
 *                     - live airdrops (who is giving tokens away, KYC/ends date)
 *                     - the public Bitcoin puzzle (addresses whose BTC anyone can claim by
 *                       solving the private key — it is the puzzle's whole design)
 *                     - crypto bug bounties (Immunefi/Sherlock pay $50k–$10M for a working vuln)
 * WHAT THIS NEVER DOES  sweep private keys / mnemonics / seed phrases found on the web, drain a
 *                     wallet it does not own, or touch anyone else's funds. That is theft, not
 *                     "BTC laying around", and it is deliberately not implemented here.
 *
 *   node scripts/btc-harvest.cjs                 full run, write report
 *   node scripts/btc-harvest.cjs --dry-run       print, write nothing
 *   node scripts/btc-harvest.cjs --json          machine output only
 *   node scripts/btc-harvest.cjs --whale 5       whale threshold in BTC (default 10)
 *   node scripts/btc-harvest.cjs --puzzle-scan 25  how many puzzle addresses to balance-check
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'outputs');
const DATA_DIR = path.join(ROOT, 'server', 'data', 'btc-harvest');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const DRY = flag('--dry-run');
const JSON_ONLY = flag('--json');
const WHALE_BTC = Number(val('--whale', 10)) || 10;
const PUZZLE_SCAN = Number(val('--puzzle-scan', 250)) || 250;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { timeout = 15000, headers = {}, method = 'GET', body = null } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method,
      signal: ctl.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'application/json,text/html,*/*', ...headers },
      body,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, url: res.url, text };
  } catch (e) {
    return { ok: false, status: 0, url, text: '', error: e.name === 'AbortError' ? 'timeout' : String(e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

function tryJson(text) { try { return JSON.parse(text); } catch { return null; } }
function fmtDate(s) { // '20261210' -> '2026-12-10'
  if (!s || !/^\d{8}$/.test(String(s))) return s || null;
  const t = String(s); return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
}
function sats(x) { return Number(x) || 0; }
function btc(x) { return sats(x) / 1e8; }
function usd(btcAmt, price) { return btcAmt * (Number(price) || 0); }
function money(n) { return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }); }

// ───────────────────────────────────────────────────────────── sources

async function srcPrice() {
  const r = await get('https://blockchain.info/ticker');
  const j = tryJson(r.text);
  if (!r.ok || !j || !j.USD) return { name: 'price', status: 'error', note: r.error || `HTTP ${r.status}`, items: [] };
  return {
    name: 'price', status: 'ok', note: null,
    price: j.USD.last,
    items: [{ kind: 'price', symbol: 'BTC/USD', usd: j.USD.last, change24h: j.USD['15m'] }],
  };
}

async function srcFees() {
  const r = await get('https://mempool.space/api/v1/fees/recommended');
  const j = tryJson(r.text);
  if (!r.ok || !j) return { name: 'fees', status: 'error', note: r.error || `HTTP ${r.status}`, items: [] };
  return {
    name: 'fees', status: 'ok', note: null,
    items: [{ kind: 'fees', fastest: j.fastestFee, halfHour: j.halfHourFee, hour: j.hourFee, economy: j.economyFee }],
  };
}

async function srcWhale(price) {
  const r = await get('https://mempool.space/api/mempool/recent');
  const j = tryJson(r.text);
  if (!r.ok || !Array.isArray(j)) return { name: 'whale', status: 'error', note: r.error || `HTTP ${r.status}`, items: [] };
  const threshold = WHALE_BTC * 1e8;
  const big = j
    .map((t) => ({ txid: t.txid, btc: btc(t.value), feeSats: sats(t.fee), vsize: sats(t.vsize) }))
    .filter((t) => sats(t.btc) >= 0 && t.btc * 1e8 >= threshold)
    .sort((a, b) => b.btc - a.btc)
    .slice(0, 15)
    .map((t) => ({ kind: 'whale', ...t, usd: usd(t.btc, price), link: `https://mempool.space/tx/${t.txid}` }));
  const max = j.map((t) => btc(t.value)).sort((a, b) => b - a)[0] || 0;
  return { name: 'whale', status: 'ok', note: `${big.length} tx ≥ ${WHALE_BTC} BTC in the current mempool snapshot (largest ${max.toFixed(4)} BTC)`, items: big };
}

async function srcBlocks(price) {
  const r = await get('https://mempool.space/api/v1/blocks');
  const j = tryJson(r.text);
  if (!r.ok || !Array.isArray(j)) return { name: 'blocks', status: 'error', note: r.error || `HTTP ${r.status}`, items: [] };
  const items = j.slice(0, 6).map((b) => {
    const reward = sats(b.extras && b.extras.reward);
    const fees = sats(b.extras && b.extras.totalFees);
    return {
      kind: 'block', height: b.height, txCount: b.tx_count, ts: b.timestamp,
      rewardBtc: btc(reward), feesBtc: btc(fees), totalBtc: btc(reward + fees),
      usd: usd(btc(reward + fees), price),
    };
  });
  return { name: 'blocks', status: 'ok', note: `last ${items.length} blocks; miner take = subsidy + fees`, items };
}

async function srcAirdrops() {
  const r = await get('https://airdrops.io/latest/', { headers: { accept: 'text/html' } });
  if (!r.ok || r.text.length < 2000) return { name: 'airdrops', status: 'error', note: r.error || `HTTP ${r.status}`, items: [] };
  const html = r.text;
  const items = [];
  const artRe = /<article\b[^>]*class="[^"]*airdrop-click[^"]*"[^>]*>([\s\S]*?)<\/article>/g;
  let m;
  while ((m = artRe.exec(html))) {
    const block = m[0];
    const inner = m[1];
    const attr = (k) => { const mm = block.match(new RegExp(`data-${k}="([^"]*)"`)); return mm ? mm[1] : null; };
    const title = (inner.match(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i) || [, ''])[1].replace(/<[^>]+>/g, '').trim();
    if (!title) continue;
    const linkM = inner.match(/href="(\/visit\/[^"]+|\/out\/[^"]+|https?:\/\/[^"]+)"/i);
    const cats = attr('temperature') != null
      ? (block.match(/categories-([a-z0-9-]+)/i) || [, null])[1]
      : null;
    items.push({
      kind: 'airdrop', name: title,
      status: /ongoing/.test(block) ? 'ongoing' : (/ended|expired/.test(block) ? 'ended' : 'unconfirmed'),
      ends: fmtDate(attr('ends')), start: fmtDate(attr('start')),
      kyc: attr('kyc-required') === '1',
      temperature: attr('temperature'),
      category: cats,
      link: linkM ? (linkM[1].startsWith('http') ? linkM[1] : `https://airdrops.io${linkM[1]}`) : 'https://airdrops.io/latest/',
    });
    if (items.length >= 25) break;
  }
  if (!items.length) return { name: 'airdrops', status: 'error', note: 'no airdrop cards parsed (markup may have changed)', items: [] };
  return { name: 'airdrops', status: 'ok', note: `${items.length} live cards from airdrops.io/latest`, items };
}

async function srcPuzzle() {
  const r = await get('https://privatekeys.pw/puzzles/bitcoin-puzzle-tx', { headers: { accept: 'text/html' }, timeout: 20000 });
  if (!r.ok || r.text.length < 2000) return { name: 'puzzle', status: 'error', note: r.error || `HTTP ${r.status}`, items: [] };
  // Map puzzle number -> address: each address is preceded (within a short window) by its
  // "Puzzle #N" heading. Taking document tail was wrong (footer/vanity addresses); the money
  // sits in the higher-numbered puzzles, so map N->addr and check the highest N.
  const html = r.text;
  const pairs = new Map(); // N -> address
  for (const m of html.matchAll(/data-balance-address="([^"]+)"/g)) {
    const addr = m[1];
    const back = html.slice(Math.max(0, m.index - 4000), m.index);
    const nums = [...back.matchAll(/Puzzle\s*#\s*(\d+)/g)];
    if (nums.length) { const n = Number(nums[nums.length - 1][1]); if (!pairs.has(n)) pairs.set(n, addr); }
  }
  if (pairs.size < 10) return { name: 'puzzle', status: 'error', note: `only ${pairs.size} puzzle addresses mapped`, items: [] };

  // Funded puzzles are not contiguous (#71–74 hold BTC, #75–#130 mostly swept, #140/#150/#160
  // hold more), so scan every mapped puzzle from #66 up. Balances come from blockchain.info's
  // multiaddr batch (≈50/call) — one call per few dozen addresses instead of one each.
  const nums = [...pairs.keys()].filter((n) => n >= 66).sort((a, b) => a - b).slice(0, PUZZLE_SCAN);
  const balance = new Map(); // addr -> satoshis
  const CHUNK = 50;
  for (let i = 0; i < nums.length; i += CHUNK) {
    const chunk = nums.slice(i, i + CHUNK);
    const q = chunk.map((n) => pairs.get(n)).join('|');
    const r2 = await get(`https://blockchain.info/multiaddr?active=${encodeURIComponent(q)}&n=0`, { timeout: 20000 });
    const j2 = tryJson(r2.text);
    if (j2 && Array.isArray(j2.addresses)) {
      for (const a of j2.addresses) balance.set(a.address, sats(a.final_balance));
    }
    await sleep(400);
  }
  const items = [];
  for (const n of nums) {
    const addr = pairs.get(n);
    const bal = balance.get(addr);
    if (bal == null) continue;
    if (bal > 0) items.push({ kind: 'puzzle', puzzle: n, address: addr, balanceBtc: btc(bal), link: `https://mempool.space/address/${addr}` });
  }
  items.sort((a, b) => b.balanceBtc - a.balanceBtc);
  const total = items.reduce((s, x) => s + x.balanceBtc, 0);
  const checked = nums.filter((n) => balance.has(pairs.get(n))).length;
  const capped = nums.length < [...pairs.keys()].filter((n) => n >= 66).length;
  return {
    name: 'puzzle', status: checked ? 'ok' : 'error',
    note: checked
      ? `${checked} puzzle addresses balance-checked (#${nums[0]}–#${nums[nums.length - 1]}${capped ? ', capped' : ''}); ${items.length} still unspent (${total.toFixed(8)} BTC). Claimable only by solving the key — the puzzle's design, not a leak.`
      : 'balance batch returned nothing usable',
    items,
  };
}

async function srcBounties() {
  // Immunefi's live list is JS-rendered and its API answers the app shell, not JSON; HackerOne
  // gates its GraphQL. Rather than invent a program list, return the platforms themselves — a
  // static, verifiable directory the operator opens manually. Each pays in crypto for a working
  // vuln, which is the highest-value "money on the table" for a pentester.
  const r = await get('https://immunefi.com/public-api/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query: '{ bounties { nodes { project { name } maximumReward } } }' }),
    timeout: 12000,
  });
  const j = tryJson(r.text);
  if (j && Array.isArray(j?.data?.bounties?.nodes)) {
    const items = j.data.bounties.nodes.slice(0, 25).map((b) => ({
      kind: 'bounty', name: b?.project?.name || 'unknown', maxRewardUsd: Number(b?.maximumReward) || null,
      link: 'https://immunefi.com/bug-bounty/',
    }));
    return { name: 'bounties', status: 'ok', note: `${items.length} live Immunefi programs (API answered)`, items };
  }
  const platforms = [
    { name: 'Immunefi — web3 bug bounties', link: 'https://immunefi.com/bug-bounty/' },
    { name: 'Code4rena — competitive audits', link: 'https://code4rena.com/audits' },
    { name: 'Sherlock — audit contests', link: 'https://audits.sherlock.xyz/contests' },
    { name: 'Cantina — security reviews', link: 'https://cantina.xyz/competitions' },
    { name: 'HackerOne — crypto programs', link: 'https://hackerone.com/opportunities/all/search?asset=CRYPTOCURRENCY' },
    { name: 'Bugcrowd — crypto programs', link: 'https://bugcrowd.com/programs?category=cryptocurrency' },
  ].map((p) => ({ kind: 'bounty-platform', ...p, maxRewardUsd: null }));
  return {
    name: 'bounties', status: 'directory',
    note: 'Live program lists are JS-rendered (Immunefi API answers the app shell; HackerOne GraphQL is gated). These are the platforms — open each for current programs. All pay in crypto for a working vuln.',
    items: platforms,
  };
}

// ───────────────────────────────────────────────────────────── run

function mdEscape(s) { return String(s == null ? '' : s).replace(/\|/g, '\\|'); }

function render(report) {
  const { ts, price, sources } = report;
  const L = [];
  L.push(`# BTC harvest — ${new Date(ts).toISOString().slice(0, 10)}`);
  L.push('');
  L.push('Read-only scan of public sources for free / claimable / unspent crypto money and chain flow.');
  L.push('No keys, no signing, no wallets touched. It never sweeps leaked keys — that is theft, not a loophole.');
  L.push('');
  L.push(`BTC/USD reference: **${price ? money(price) : 'unavailable'}**`);
  L.push('');
  L.push('## Source status');
  L.push('');
  L.push('| source | status | note |');
  L.push('|---|---|---|');
  for (const s of sources) L.push(`| ${s.name} | ${s.status} | ${mdEscape(s.note || '')} |`);
  L.push('');

  const by = (n) => sources.find((s) => s.name === n) || { items: [] };

  const whale = by('whale').items;
  L.push('## Whale flow (mempool snapshot)');
  L.push('');
  if (!whale.length) L.push(`_No pending transaction ≥ ${WHALE_BTC} BTC in this snapshot._`);
  else {
    L.push('| BTC | USD | vsize | tx |');
    L.push('|---|---:|---:|---|');
    for (const w of whale) L.push(`| ${w.btc.toFixed(4)} | ${money(w.usd)} | ${w.vsize} | [${w.txid.slice(0, 12)}…](${w.link}) |`);
  }
  L.push('');

  const blocks = by('blocks').items;
  if (blocks.length) {
    L.push('## Recent blocks (what miners are taking)');
    L.push('');
    L.push('| height | txs | reward | fees | total | USD |');
    L.push('|---:|---:|---:|---:|---:|---:|');
    for (const b of blocks) L.push(`| ${b.height} | ${b.txCount} | ${b.rewardBtc.toFixed(4)} | ${b.feesBtc.toFixed(4)} | ${b.totalBtc.toFixed(4)} | ${money(b.usd)} |`);
    L.push('');
  }

  const air = by('airdrops').items;
  L.push('## Live airdrops (airdrops.io/latest)');
  L.push('');
  if (!air.length) L.push('_No airdrop cards parsed this run._');
  else {
    L.push('| project | status | ends | KYC | heat | category | link |');
    L.push('|---|---|---|---:|---:|---|---|');
    for (const a of air) L.push(`| ${mdEscape(a.name)} | ${a.status} | ${a.ends || '—'} | ${a.kyc ? 'yes' : 'no'} | ${a.temperature || '—'} | ${a.category || '—'} | [open](${a.link}) |`);
  }
  L.push('');

  const pz = by('puzzle').items;
  L.push('## Bitcoin puzzle — unspent and publicly claimable');
  L.push('');
  L.push(by('puzzle').note || '');
  L.push('');
  if (pz.length) {
    L.push('| puzzle | address | BTC | link |');
    L.push('|---:|---|---:|---|');
    for (const p of pz) L.push(`| #${p.puzzle} | \`${p.address}\` | ${p.balanceBtc.toFixed(8)} | [mempool](${p.link}) |`);
    L.push('');
  }

  const bt = by('bounties');
  L.push('## Crypto bug bounties (real money for a working vuln)');
  L.push('');
  L.push(bt.note || '');
  if (bt.items.length) {
    L.push('');
    L.push('| program | max reward | link |');
    L.push('|---|---:|---|');
    for (const b of bt.items) L.push(`| ${mdEscape(b.name)} | ${b.maxRewardUsd ? money(b.maxRewardUsd) : '—'} | [open](${b.link}) |`);
  }
  L.push('');
  L.push('---');
  L.push(`Generated by \`scripts/btc-harvest.cjs\` at ${new Date(ts).toISOString()}. Read-only over public data.`);
  L.push('');
  return L.join('\n');
}

async function main() {
  const ts = Date.now();
  const priceSrc = await srcPrice();
  const price = priceSrc.price || 0;

  const tasks = [
    Promise.resolve(priceSrc),
    srcFees(),
    srcWhale(price),
    srcBlocks(price),
    srcAirdrops(),
    srcPuzzle(),
    srcBounties(),
  ];
  const sources = await Promise.all(tasks);

  const report = { ts, price, sources };
  const totalItems = sources.reduce((n, s) => n + (s.items ? s.items.length : 0), 0);

  if (JSON_ONLY) { console.log(JSON.stringify(report, null, 2)); return; }

  const md = render(report);
  console.log(md);

  if (DRY) { console.log(`\n[dry-run] ${sources.length} sources, ${totalItems} items — nothing written.`); return; }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const date = new Date(ts).toISOString().slice(0, 10);
  const mdPath = path.join(OUT_DIR, `btc-harvest-${date}.md`);
  fs.writeFileSync(mdPath, md);
  const line = JSON.stringify({ ts, price, sources: sources.map((s) => ({ name: s.name, status: s.status, items: s.items ? s.items.length : 0, note: s.note })) });
  fs.appendFileSync(path.join(DATA_DIR, 'runs.jsonl'), line + '\n');
  for (const s of sources) for (const it of (s.items || [])) fs.appendFileSync(path.join(DATA_DIR, 'items.jsonl'), JSON.stringify({ ts, source: s.name, ...it }) + '\n');
  console.log(`\nWrote ${path.relative(ROOT, mdPath)} (${sources.length} sources, ${totalItems} items).`);
}

main().catch((e) => { console.error('btc-harvest failed:', e && e.stack || e); process.exit(1); });
