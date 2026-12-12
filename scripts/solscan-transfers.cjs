#!/usr/bin/env node
'use strict';
/**
 * solscan-transfers.cjs — read an account's transfer history from Solscan Pro.
 *
 *   node scripts/solscan-transfers.cjs <address> [options]
 *
 * Options:
 *   --flow in|out          only incoming or outgoing (Solscan `flow`)
 *   --mint <MINT>          filter to one token mint (comma-separated, max 5)
 *   --types <A,B>          activity_type filter, e.g. ACTIVITY_SPL_TRANSFER,ACTIVITY_SOL_TRANSFER
 *                          (default: no filter — see every transfer the plan returns)
 *   --page <n>             page number (default 1)
 *   --page-size <n>        10/20/30/40/60/100 (default 100)
 *   --from <unix|ISO>      only transfers at/after this time
 *   --to <unix|ISO>        only transfers at/before this time
 *   --json                 print the raw API payload instead of the table
 *   --quiet                table without the header line
 *
 * Auth: the API key is read from ~/.secrets.env first (the store
 * `/home/ghost/bin/secret-add` writes, mode 600), then server/.env, then .env,
 * then process.env — store first so a frozen pm2 env cannot shadow a rotated
 * key (§23). The key is sent in the `token` header and is NEVER printed, logged
 * or echoed. No key → a clear message and exit 2, never a silent fallback:
 * Solscan Pro has no anonymous tier, so there is nothing to fall back to.
 *
 * Endpoint (verified 2026-12-12): GET https://pro-api.solscan.io/v2.0/account/transfer
 *   header: token: <API_KEY>
 *   params: address (required), activity_type[], flow, token, token_account,
 *           page, page_size, from_time, to_time, sort_by, sort_order
 *   401 = missing/invalid token, 429 = rate limited, 400 = bad address.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const API = 'https://pro-api.solscan.io/v2.0/account/transfer';
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// ---- secret store -------------------------------------------------------
function loadEnvFile(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of raw.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

// Store first, then project env files, then whatever the process already has.
function apiKey() {
  const storeFirst = [
    path.join(os.homedir(), '.secrets.env'),
    path.join(ROOT, 'server', '.env'),
    path.join(ROOT, '.env'),
  ];
  for (const f of storeFirst) {
    const before = process.env.SOLSCAN_API_KEY;
    loadEnvFile(f);
    if (process.env.SOLSCAN_API_KEY && process.env.SOLSCAN_API_KEY !== before) break;
  }
  return String(process.env.SOLSCAN_API_KEY || '').trim();
}

// ---- args ---------------------------------------------------------------
function parseArgs(argv) {
  const out = { address: '', flow: '', mint: '', types: '', page: 1, pageSize: 100, from: '', to: '', json: false, quiet: false };
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => rest[++i];
    switch (a) {
      case '--flow': out.flow = String(next() || '').toLowerCase(); break;
      case '--mint': out.mint = String(next() || ''); break;
      case '--types': out.types = String(next() || ''); break;
      case '--page': out.page = Number(next()) || 1; break;
      case '--page-size': out.pageSize = Number(next()) || 100; break;
      case '--from': out.from = String(next() || ''); break;
      case '--to': out.to = String(next() || ''); break;
      case '--json': out.json = true; break;
      case '--quiet': out.quiet = true; break;
      case '-h': case '--help': out.help = true; break;
      default:
        if (a.startsWith('--')) { out.error = `unknown option ${a}`; }
        else if (!out.address) out.address = a;
        else out.error = `unexpected argument ${a}`;
    }
  }
  return out;
}

function toUnix(v) {
  if (!v) return '';
  if (/^\d+$/.test(v)) return v;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? String(Math.floor(ms / 1000)) : '';
}

// ---- helpers ------------------------------------------------------------
const short = (s, n = 4) => (typeof s === 'string' && s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : String(s || '—'));
const pad = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

function fmtAmount(item) {
  const raw = item.amount;
  const dec = Number(item.token_decimals);
  if (raw === undefined || raw === null || raw === '') return '—';
  const n = Number(raw);
  if (!Number.isFinite(n)) return String(raw);
  if (!Number.isFinite(dec) || dec <= 0) return String(n);
  const v = n / 10 ** dec;
  if (v === 0) return '0';
  if (Math.abs(v) >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 6 });
  return v.toPrecision(6).replace(/0+$/, '').replace(/\.$/, '');
}

function fmtTime(item) {
  const t = Number(item.block_time);
  if (!Number.isFinite(t) || t <= 0) return item.time || '—';
  return new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function directionOf(item, address) {
  if (item.flow === 'in' || item.flow === 'out') return item.flow;
  if (item.to_address === address) return 'in';
  if (item.from_address === address) return 'out';
  return '?';
}

function counterpartyOf(item, address) {
  return directionOf(item, address) === 'in' ? item.from_address : item.to_address;
}

// ---- main ---------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, '')); return 0; }
  if (args.error) { console.error(`✗ ${args.error}`); return 2; }
  if (!args.address) { console.error('✗ an address is required: node scripts/solscan-transfers.cjs <address> [options]'); return 2; }
  if (!BASE58.test(args.address)) { console.error(`✗ not a base58 Solana address: ${args.address}`); return 2; }

  const key = apiKey();
  if (!key) {
    console.error('✗ no Solscan key found.');
    console.error('  Solscan Pro has no anonymous tier, so there is nothing to fall back to.');
    console.error('  Add it through the silent intake (never in chat, §23):');
    console.error('      ~/bin/secret-add SOLSCAN_API_KEY');
    return 2;
  }

  const qs = new URLSearchParams({ address: args.address, page: String(args.page), page_size: String(args.pageSize) });
  if (args.flow === 'in' || args.flow === 'out') qs.set('flow', args.flow);
  if (args.mint) qs.set('token', args.mint);
  if (args.types) qs.set('activity_type', args.types);
  const from = toUnix(args.from);
  const to = toUnix(args.to);
  if (from) qs.set('from_time', from);
  if (to) qs.set('to_time', to);

  let res, body;
  try {
    res = await fetch(`${API}?${qs.toString()}`, {
      headers: { token: key, accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    console.error(`✗ request failed: ${err && err.message ? err.message : err}`);
    return 1;
  }

  if (!res.ok || body.success === false) {
    const code = (body.errors && body.errors.code) || res.status;
    const msg = (body.errors && body.errors.message) || res.statusText || 'unknown';
    console.error(`✗ solscan HTTP ${res.status} (${code}): ${msg}`);
    if (res.status === 401) console.error('  the key was rejected — rotate it and re-add with secret-add (§23.2).');
    if (res.status === 429) console.error('  rate limited — Solscan Pro allows ~1,000–3,000 req/60s by plan.');
    return 1;
  }

  const rows = Array.isArray(body.data) ? body.data : [];
  if (args.json) { console.log(JSON.stringify(body, null, 2)); return 0; }

  if (!args.quiet) {
    console.log(`Solscan transfers · ${args.address}${args.flow ? ` · flow=${args.flow}` : ''} · page ${args.page} · ${rows.length} row(s)`);
  }
  if (!rows.length) {
    console.log('  (no transfers returned for this filter)');
    return 0;
  }

  const head = `${pad('time (UTC)', 21)} ${pad('dir', 4)} ${padL('amount', 18)} ${pad('token', 12)} ${pad('counterparty', 15)} tx`;
  console.log(head);
  console.log('-'.repeat(head.length));
  for (const item of rows) {
    const dir = directionOf(item, args.address);
    const arrow = dir === 'in' ? '← in' : dir === 'out' ? '→ out' : '  ?  ';
    console.log(
      `${pad(fmtTime(item), 21)} ${pad(arrow, 5)} ${padL(fmtAmount(item), 18)} ${pad(short(item.token_address), 12)} ${pad(short(counterpartyOf(item, args.address)), 15)} ${short(item.trans_id, 8)}`,
    );
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`✗ ${err && err.message ? err.message : err}`);
  process.exit(1);
});
