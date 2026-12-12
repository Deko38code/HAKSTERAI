'use strict';
/**
 * cryptoPayments.js — multi-chain crypto checkout alongside Stripe and Bitcoin.
 *
 * Owner (2026-12-13): "can we use with haksterai.com for btc payments etc" →
 * "sol and others is fine to". This is the multi-coin half of the same billing
 * system the BTC module already implements: a customer pays in SOL, USDC or ETH,
 * and the paid invoice applies the SAME catalog plan through the SAME applier the
 * Stripe webhook and the BTC rail use (applyBtcPlanPaid in index.js) — so
 * entitlement, the CLI gate and the tracker gate read a SOL/USDC purchase
 * identically to a card purchase.
 *
 * WATCH-ONLY, NO CUSTODY: the module only ever reads public chain data for an
 * address the owner supplies through env. No private key, mnemonic or seed is
 * read, derived, stored or accepted. The server can watch a payment arrive; it
 * cannot move funds.
 *
 * Assets:
 *   - SOL            native Solana
 *   - USDC (Solana)  SPL USDC
 *   - ETH            native Ethereum
 *   - USDC / USDT    ERC-20 on ethereum, base, polygon, arbitrum
 *
 * Config (env only, names reported, values never logged):
 *   CRYPTO_SOL_ADDRESS   Solana address that receives SOL / USDC (SPL)
 *   CRYPTO_SOL_RPC       optional comma-separated Solana RPC endpoints
 *   CRYPTO_EVM_ADDRESS   0x… address that receives ETH / USDC / USDT on every EVM chain
 *   ALCHEMY_API_KEY      enables EVM reads (alchemy_getAssetTransfers)
 *   CRYPTO_EVM_CHAINS    optional, default "base,ethereum,polygon,arbitrum"
 *   CRYPTO_RECONCILE     "off" disables the background reconciler
 *
 * Nothing here invents a payment. With no address configured every route answers
 * 503 and names the env var to set — it never fakes a paid invoice.
 *
 * Push-payment model: each invoice quotes a unique USD amount (nudged by a few
 * cents, spaced wide enough that two open invoices can never match the same
 * transfer) and the customer sends the exact crypto amount to the shared address.
 * The received transfer is consumed once (data/crypto-seen.json), so one payment
 * can never be credited twice.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const INVOICE_FILE = process.env.CRYPTO_INVOICE_FILE || path.join(DATA_DIR, 'crypto-invoices.json');
const SEEN_FILE = process.env.CRYPTO_SEEN_FILE || path.join(DATA_DIR, 'crypto-seen.json');
const DEFAULT_TTL_MS = Number(process.env.CRYPTO_INVOICE_TTL_MS) || 30 * 60 * 1000;
const PRICE_BUFFER = 1.005; // +0.5 % on native coins so a small price move never makes a correct payment fall short
const SEEN_CAP = 2000;

const env = (name) => String(process.env[name] || '').trim();

// ── asset table (contracts are public constants, not secrets) ───────────────
const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const ASSETS = {
  sol: {
    id: 'sol', label: 'SOL', chain: 'solana', network: 'solana', kind: 'native',
    symbol: 'SOL', decimals: 6, priceSymbol: 'sol', color: '#9945ff', stable: false,
  },
  usdc_sol: {
    id: 'usdc_sol', label: 'USDC (Solana)', chain: 'solana', network: 'solana', kind: 'spl',
    mint: SOLANA_USDC_MINT, symbol: 'USDC', decimals: 6, stable: true, color: '#2775ca',
  },
  eth: {
    id: 'eth', label: 'ETH', chain: 'ethereum', network: 'ethereum', kind: 'native',
    symbol: 'ETH', decimals: 6, priceSymbol: 'eth', color: '#627eea', stable: false,
  },
  usdc_eth: {
    id: 'usdc_eth', label: 'USDC (Ethereum)', chain: 'ethereum', network: 'ethereum', kind: 'erc20',
    contract: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6, stable: true, color: '#2775ca',
  },
  usdt_eth: {
    id: 'usdt_eth', label: 'USDT (Ethereum)', chain: 'ethereum', network: 'ethereum', kind: 'erc20',
    contract: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6, stable: true, color: '#26a17b',
  },
  usdc_base: {
    id: 'usdc_base', label: 'USDC (Base)', chain: 'base', network: 'base', kind: 'erc20',
    contract: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6, stable: true, color: '#0052ff',
  },
  usdc_poly: {
    id: 'usdc_poly', label: 'USDC (Polygon)', chain: 'polygon', network: 'polygon', kind: 'erc20',
    contract: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', symbol: 'USDC', decimals: 6, stable: true, color: '#8247e5',
  },
  usdt_poly: {
    id: 'usdt_poly', label: 'USDT (Polygon)', chain: 'polygon', network: 'polygon', kind: 'erc20',
    contract: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', symbol: 'USDT', decimals: 6, stable: true, color: '#26a17b',
  },
  usdc_arb: {
    id: 'usdc_arb', label: 'USDC (Arbitrum)', chain: 'arbitrum', network: 'arbitrum', kind: 'erc20',
    contract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', decimals: 6, stable: true, color: '#28a0f0',
  },
  usdt_arb: {
    id: 'usdt_arb', label: 'USDT (Arbitrum)', chain: 'arbitrum', network: 'arbitrum', kind: 'erc20',
    contract: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', symbol: 'USDT', decimals: 6, stable: true, color: '#26a17b',
  },
};

const EVM_CHAIN_NET = {
  ethereum: { alchemy: 'eth-mainnet', lookbackBlocks: 1200 },
  base: { alchemy: 'base-mainnet', lookbackBlocks: 300 },
  polygon: { alchemy: 'polygon-mainnet', lookbackBlocks: 1200 },
  arbitrum: { alchemy: 'arb-mainnet', lookbackBlocks: 4000 },
};

const SOLANA_RPC_DEFAULT = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
  'https://solana.drpc.org',
];

// ── config (never returns or logs a secret) ─────────────────────────────────
function evmChains() {
  const raw = env('CRYPTO_EVM_CHAINS');
  const list = (raw ? raw.split(',') : ['base', 'ethereum', 'polygon', 'arbitrum'])
    .map((s) => s.trim().toLowerCase())
    .filter((s) => !!EVM_CHAIN_NET[s]);
  return Array.from(new Set(list));
}

function solanaEndpoints() {
  const raw = env('CRYPTO_SOL_RPC');
  const list = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  return list.length ? list : SOLANA_RPC_DEFAULT;
}

function config() {
  return {
    solAddress: env('CRYPTO_SOL_ADDRESS'),
    solRpc: solanaEndpoints(),
    evmAddress: env('CRYPTO_EVM_ADDRESS'),
    alchemyKey: env('ALCHEMY_API_KEY'),
    evmChains: evmChains(),
  };
}

function isEvmAddress(a) { return /^0x[0-9a-fA-F]{40}$/.test(String(a || '')); }
function isSolanaAddress(a) { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(a || '')); }

function enabledAssets() {
  const c = config();
  const out = [];
  const solOk = isSolanaAddress(c.solAddress);
  const evmOk = isEvmAddress(c.evmAddress) && !!c.alchemyKey;
  for (const asset of Object.values(ASSETS)) {
    if (asset.chain === 'solana' && solOk) out.push(asset);
    if (EVM_CHAIN_NET[asset.chain] && evmOk && c.evmChains.includes(asset.chain)) out.push(asset);
  }
  return out;
}

// Public status for the API and the plans page. Asset names and a boolean only —
// never an address, a key or a token.
function status() {
  const c = config();
  const assets = enabledAssets();
  const missing = [];
  if (!isSolanaAddress(c.solAddress)) missing.push('CRYPTO_SOL_ADDRESS');
  if (!isEvmAddress(c.evmAddress)) missing.push('CRYPTO_EVM_ADDRESS');
  if (!c.alchemyKey) missing.push('ALCHEMY_API_KEY');
  return {
    configured: assets.length > 0,
    assets: assets.map((a) => ({
      id: a.id, label: a.label, chain: a.chain, network: a.network,
      symbol: a.symbol, stable: a.stable, color: a.color,
    })),
    networks: Array.from(new Set(assets.map((a) => a.network))),
    missing,
    invoiceTtlMs: DEFAULT_TTL_MS,
  };
}

// ── small helpers (same idioms as btcPayments) ──────────────────────────────
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {} }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJsonAtomic(file, value) {
  ensureDir();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadInvoices() {
  const data = readJson(INVOICE_FILE, { invoices: {} });
  if (!data || typeof data !== 'object' || !data.invoices) return { invoices: {} };
  return data;
}
function saveInvoices(store) { writeJsonAtomic(INVOICE_FILE, store); }

function getInvoice(id) { return loadInvoices().invoices[String(id || '')] || null; }
function listPending() {
  const { invoices } = loadInvoices();
  return Object.values(invoices).filter((inv) => inv && inv.status === 'pending');
}
function findByProviderId(provider, providerInvoiceId) {
  const { invoices } = loadInvoices();
  return Object.values(invoices).find(
    (inv) => inv && inv.provider === provider && String(inv.providerInvoiceId) === String(providerInvoiceId),
  ) || null;
}
function updateInvoice(id, patch) {
  const store = loadInvoices();
  if (!store.invoices[id]) return null;
  store.invoices[id] = { ...store.invoices[id], ...patch, updatedAt: new Date().toISOString() };
  saveInvoices(store);
  return store.invoices[id];
}

async function httpJson(url, { method = 'GET', headers = {}, body, timeoutMs = 12000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers, body, signal: ac.signal });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
    if (!res.ok) {
      const detail = json && (json.error?.message || json.error || json.message) || `HTTP ${res.status}`;
      throw new Error(String(detail).slice(0, 200));
    }
    return json;
  } finally {
    clearTimeout(t);
  }
}

function round(v, decimals) { const f = Math.pow(10, decimals); return Math.round(v * f) / f; }

// ── price (read from the shared market snapshot; never a guessed number) ────
function priceUsd(asset) {
  if (asset.stable) return 1;
  try {
    const ms = require('./marketStats');
    const snap = ms.snapshot();
    const top = Array.isArray(snap && snap.top) ? snap.top : [];
    const row = top.find((r) => String(r.symbol || '').toLowerCase() === String(asset.priceSymbol || '').toLowerCase());
    if (row && Number(row.priceUsd) > 0) return Number(row.priceUsd);
  } catch (_) { /* fall through */ }
  return null;
}

// ── unique-amount allocation ────────────────────────────────────────────────
// Two open invoices on the same asset must never be payable by the same transfer.
// Stablecoins get 5-cent spacing (±2-cent tolerance); native coins get at least a
// 4% spacing with a 1.5% tolerance, so the bands cannot overlap even while the
// price moves between the quote and the payment.
function spacingFor(asset, baseUsd) {
  if (asset.stable) return 0.05;
  return Math.max(0.5, Math.ceil(baseUsd * 0.04 * 100) / 100);
}
function toleranceFor(asset, dueUsd) {
  if (asset.stable) return Math.max(0.02, dueUsd * 0.001);
  return Math.max(0.05, dueUsd * 0.015);
}

function allocateDueUsd(asset, baseUsd) {
  const store = loadInvoices();
  const used = new Set();
  const now = Date.now();
  for (const inv of Object.values(store.invoices)) {
    if (!inv || inv.status !== 'pending' || inv.assetId !== asset.id) continue;
    if (inv.expiresAt && now > new Date(inv.expiresAt).getTime()) continue;
    used.add(Number(inv.amountUsdDue).toFixed(2));
  }
  const step = spacingFor(asset, baseUsd);
  for (let k = 0; k < 200; k++) {
    const v = round(baseUsd + k * step, 2);
    if (!used.has(v.toFixed(2))) return v;
  }
  const e = new Error('too many open crypto invoices for this asset; try again in a few minutes');
  e.code = 'busy';
  throw e;
}

// ── create ──────────────────────────────────────────────────────────────────
function createInvoice({ plan, price, amountCents, currency = 'usd', user, email, assetId, description }) {
  const asset = ASSETS[String(assetId || '').toLowerCase()];
  if (!asset) { const e = new Error('unknown crypto asset'); e.code = 'bad_asset'; throw e; }
  if (!enabledAssets().some((a) => a.id === asset.id)) {
    const e = new Error(`Crypto payments for ${asset.label} are not configured yet. Set CRYPTO_SOL_ADDRESS or CRYPTO_EVM_ADDRESS + ALCHEMY_API_KEY.`);
    e.code = 'not_configured';
    throw e;
  }
  const baseUsd = Number(amountCents) / 100;
  if (!(baseUsd > 0)) { const e = new Error('amount must be greater than zero'); e.code = 'bad_amount'; throw e; }

  const px = priceUsd(asset);
  if (!(px > 0)) {
    const e = new Error(`${asset.symbol} price is not available yet; try again in a moment`);
    e.code = 'no_price';
    throw e;
  }

  const dueUsd = allocateDueUsd(asset, baseUsd);
  const amountCrypto = asset.stable
    ? round(dueUsd, asset.decimals)
    : round((dueUsd * PRICE_BUFFER) / px, asset.decimals);

  const id = 'crypto_' + crypto.randomBytes(12).toString('hex');
  const now = Date.now();
  const address = asset.chain === 'solana' ? config().solAddress : config().evmAddress;

  const invoice = {
    id,
    provider: 'crypto',
    providerInvoiceId: id, // unique per invoice — the applier dedupes on this
    assetId: asset.id,
    coin: asset.label,
    coinLabel: asset.symbol,
    chain: asset.chain,
    network: asset.network,
    kind: asset.kind,
    address,
    planId: plan.id,
    priceId: price.id,
    billingCycle: price.billingCycle || 'monthly',
    amountUsd: baseUsd,
    amountUsdDue: dueUsd,
    amountCrypto,
    priceUsd: asset.stable ? 1 : px,
    currency: String(currency || 'usd').toLowerCase(),
    userId: user ? user.id : null,
    email: user ? (user.email || null) : (email ? String(email).trim().toLowerCase() : null),
    status: 'pending',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + DEFAULT_TTL_MS).toISOString(),
    paidAt: null,
    txid: null,
    amountCryptoSeen: null,
    confirmations: 0,
    applied: false,
    description: description || `${plan.name} — ${price.name || price.billingCycle || 'plan'}`,
  };

  const store = loadInvoices();
  store.invoices[id] = invoice;
  saveInvoices(store);
  return invoice;
}

// Solana Pay URI — a wallet that understands it fills address, amount and mint.
function payUri(invoice) {
  if (invoice.chain !== 'solana') return null;
  const a = ASSETS[invoice.assetId];
  const q = new URLSearchParams({ amount: String(invoice.amountCrypto) });
  if (a && a.kind === 'spl' && a.mint) q.set('spl-token', a.mint);
  return `solana:${invoice.address}?${q.toString()}`;
}

// ── seen-transfer ledger (a transfer is credited at most once) ──────────────
function loadSeen() {
  const d = readJson(SEEN_FILE, { consumed: {} });
  if (!d || typeof d !== 'object' || !d.consumed) return { consumed: {} };
  return d;
}
function isConsumed(txid) { return !!loadSeen().consumed[String(txid)]; }
function consume(txid, invoiceId) {
  const d = loadSeen();
  d.consumed[String(txid)] = { invoiceId, at: new Date().toISOString() };
  const keys = Object.keys(d.consumed);
  if (keys.length > SEEN_CAP) {
    keys.sort((x, y) => String(d.consumed[x].at).localeCompare(String(d.consumed[y].at)));
    for (const k of keys.slice(0, keys.length - SEEN_CAP)) delete d.consumed[k];
  }
  writeJsonAtomic(SEEN_FILE, d);
}

// ── incoming-transfer readers ───────────────────────────────────────────────
const _cache = new Map(); // assetId → { at, list }
const CACHE_MS = 25 * 1000;

async function solanaRpc(method, params) {
  let lastErr = null;
  for (const url of solanaEndpoints()) {
    try {
      const out = await httpJson(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        timeoutMs: 12000,
      });
      if (out && out.error) throw new Error(out.error.message || 'rpc error');
      return out && out.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('solana rpc unavailable');
}

async function fetchSolanaIncoming(asset, sinceMs) {
  const address = config().solAddress;
  const sigs = await solanaRpc('getSignaturesForAddress', [address, { limit: 15 }]);
  const list = Array.isArray(sigs) ? sigs : [];
  const out = [];
  for (const s of list) {
    if (!s || s.err) continue;
    const ts = Number(s.blockTime || 0) * 1000;
    if (ts && ts < sinceMs) continue;
    if (isConsumed(s.signature)) continue;
    let tx;
    try {
      tx = await solanaRpc('getTransaction', [s.signature, {
        encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed',
      }]);
    } catch (_) { continue; }
    if (!tx || !tx.meta || tx.meta.err) continue;
    const keys = (tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys) || [];
    const idx = keys.findIndex((k) => (typeof k === 'string' ? k : k && k.pubkey) === address);
    if (idx < 0) continue;
    let amount = 0;
    if (asset.kind === 'native') {
      amount = (Number(tx.meta.postBalances[idx]) - Number(tx.meta.preBalances[idx])) / 1e9;
      if (idx === 0) amount -= Number(tx.meta.fee || 0) / 1e9;
    } else {
      const sum = (rows) => (Array.isArray(rows) ? rows : [])
        .filter((b) => b && b.mint === asset.mint && b.owner === address)
        .reduce((acc, b) => acc + Number((b.uiTokenAmount && b.uiTokenAmount.uiAmount) || 0), 0);
      amount = sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
    }
    if (!(amount > 0)) continue;
    out.push({ txid: s.signature, amount: round(amount, 9), timestamp: ts || Date.now() });
  }
  return out;
}

function alchemyUrl(chain) {
  const key = config().alchemyKey;
  const net = EVM_CHAIN_NET[chain];
  if (!key || !net) throw new Error(`EVM chain ${chain} is not configured`);
  return `https://${net.alchemy}/v2/${encodeURIComponent(key)}`;
}

async function evmBlockNumber(chain) {
  const out = await httpJson(alchemyUrl(chain), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
  });
  return parseInt(out && out.result, 16) || 0;
}

async function fetchEvmIncoming(asset, sinceMs) {
  const chain = EVM_CHAIN_NET[asset.chain];
  const head = await evmBlockNumber(asset.chain);
  const from = Math.max(0, head - (chain.lookbackBlocks || 1200));
  const params = {
    fromBlock: '0x' + from.toString(16),
    toAddress: config().evmAddress,
    category: asset.kind === 'native' ? ['external'] : ['erc20'],
    withMetadata: true,
    excludeZeroValue: true,
    maxCount: '0x19',
    order: 'desc',
  };
  if (asset.kind === 'erc20') params.contractAddresses = [asset.contract];
  const out = await httpJson(alchemyUrl(asset.chain), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'alchemy_getAssetTransfers', params: [params] }),
    timeoutMs: 15000,
  });
  const transfers = (out && out.result && Array.isArray(out.result.transfers)) ? out.result.transfers : [];
  return transfers
    .map((t) => ({
      txid: t.hash,
      amount: Number(t.value) || 0,
      timestamp: Date.parse(t.metadata && t.metadata.blockTimestamp) || 0,
    }))
    .filter((t) => t.amount > 0 && (!t.timestamp || t.timestamp >= sinceMs) && !isConsumed(t.txid));
}

async function incomingFor(asset, sinceMs) {
  const hit = _cache.get(asset.id);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.list;
  const list = asset.chain === 'solana'
    ? await fetchSolanaIncoming(asset, sinceMs)
    : await fetchEvmIncoming(asset, sinceMs);
  _cache.set(asset.id, { at: Date.now(), list });
  return list;
}

// ── reconcile ───────────────────────────────────────────────────────────────
function usdValueOf(invoice, asset, amount) {
  if (asset.stable) return amount;
  const px = Number(invoice.priceUsd) || 0;
  return amount * px;
}

async function reconcile(id) {
  const inv = getInvoice(id);
  if (!inv || inv.status !== 'pending') return inv;
  const asset = ASSETS[inv.assetId];
  if (!asset) return updateInvoice(inv.id, { status: 'failed', lastCheckError: 'unknown asset' });
  const createdMs = Date.parse(inv.createdAt) || Date.now();
  const sinceMs = createdMs - 10 * 60 * 1000; // 10-min grace for clock skew
  let incoming;
  try {
    incoming = await incomingFor(asset, sinceMs);
  } catch (err) {
    return updateInvoice(inv.id, { lastCheckError: String(err.message || err).slice(0, 160) });
  }
  const due = Number(inv.amountUsdDue) || Number(inv.amountUsd) || 0;
  const tol = toleranceFor(asset, due);
  let best = null;
  for (const t of incoming) {
    if (isConsumed(t.txid)) continue;
    const usd = usdValueOf(inv, asset, t.amount);
    const diff = Math.abs(usd - due);
    if (diff <= tol && (!best || diff < best.diff)) best = { ...t, usd, diff };
  }
  if (best) {
    // Consume before flipping the status: a second poll must never credit the
    // same transfer, and an already-consumed tx is skipped above.
    consume(best.txid, inv.id);
    return updateInvoice(inv.id, {
      status: 'paid',
      paidAt: new Date().toISOString(),
      txid: best.txid,
      amountCryptoSeen: best.amount,
      amountUsdSeen: round(best.usd, 2),
      confirmations: asset.chain === 'solana' ? 1 : 1,
    });
  }
  if (inv.expiresAt && Date.now() > new Date(inv.expiresAt).getTime()) {
    return updateInvoice(inv.id, { status: 'expired' });
  }
  return inv;
}

// ── background reconciler (push-payment, no webhook) ────────────────────────
function startReconciler({ onPaid, intervalMs = 60 * 1000 } = {}) {
  if (process.env.CRYPTO_RECONCILE === 'off') return { running: false, disabled: true };
  if (startReconciler._timer) return { running: true, alreadyScheduled: true };
  const tick = async () => {
    try {
      const pending = await Promise.all(listPending().map((inv) => reconcile(inv.id)));
      for (const inv of pending) {
        if (inv && inv.status === 'paid' && !inv.applied && typeof onPaid === 'function') {
          try {
            const did = await onPaid(inv);
            if (did) updateInvoice(inv.id, { applied: true, appliedAt: new Date().toISOString() });
          } catch (e) {
            updateInvoice(inv.id, { lastApplyError: String(e.message || e).slice(0, 160) });
          }
        }
      }
    } catch (_) { /* a cycle failure never stops the next one */ }
    startReconciler._timer = setTimeout(tick, intervalMs);
    if (typeof startReconciler._timer.unref === 'function') startReconciler._timer.unref();
  };
  startReconciler._timer = setTimeout(tick, 20 * 1000);
  if (typeof startReconciler._timer.unref === 'function') startReconciler._timer.unref();
  return { running: true, intervalMs };
}

function stopReconciler() {
  if (startReconciler._timer) { clearTimeout(startReconciler._timer); startReconciler._timer = null; }
}

module.exports = {
  ASSETS,
  config,
  status,
  enabledAssets,
  createInvoice,
  reconcile,
  getInvoice,
  findInvoice: getInvoice,
  findByProviderId,
  listPending,
  updateInvoice,
  payUri,
  startReconciler,
  stopReconciler,
  DATA_DIR,
  INVOICE_FILE,
};
