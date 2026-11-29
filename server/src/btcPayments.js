'use strict';
/**
 * btcPayments.js — real Bitcoin payments alongside Stripe.
 *
 * Owner (2026-11-30): "we need real btc payments sys built working fully with
 * our stripe etc". This module is the Bitcoin half of the same billing system:
 * a customer pays in BTC, and the paid event applies the SAME catalog plan
 * through the SAME tables Stripe's webhook writes (users.plan, subscriptions
 * with metadata.catalog_plan, payments) — so entitlement, the CLI gate and the
 * tracker gate all read a BTC purchase exactly like a card purchase.
 *
 * Four real providers, selected by whichever is configured:
 *   - btcpay   : self-hosted BTCPay Server (Greenfield API)   — self-custody
 *   - coinbase : Coinbase Commerce hosted checkout
 *   - opennode : OpenNode hosted checkout
 *   - onchain  : watch-only xpub + mempool.space             — pure self-custody
 *
 * Nothing here invents a payment. With no provider configured every route
 * answers 503 and says which env var to set — it never fakes a paid invoice.
 * Secrets are read from env only, never logged, never put in a response.
 *
 * BTC is push-payment, so a paid invoice grants a FIXED period (30 / 365 days)
 * that does not auto-renew — the subscription row carries
 * cancel_at_period_end = 1 and renews = false in its metadata. That is the
 * honest model: the customer pays for a term, not a silent auto-debit.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const btcHd = require('./btcHd');

const DATA_DIR = path.join(__dirname, '..', 'data');
const INVOICE_FILE = process.env.BTC_INVOICE_FILE || path.join(DATA_DIR, 'btc-invoices.json');
const CURSOR_FILE = process.env.BTC_ADDRESS_CURSOR || path.join(DATA_DIR, 'btc-address-cursor.json');
const DEFAULT_TTL_MS = Number(process.env.BTC_INVOICE_TTL_MS) || 30 * 60 * 1000;
const PRICE_BUFFER = 1.005; // +0.5 % so a small price move never makes a correct payment fall short

const env = (name) => String(process.env[name] || '').trim();

// ── config (never returns or logs a secret) ─────────────────────────────────
function config() {
  return {
    btcpay: {
      url: env('BTCPAY_URL').replace(/\/+$/, ''),
      store: env('BTCPAY_STORE_ID'),
      key: env('BTCPAY_API_KEY'),
      secret: env('BTCPAY_WEBHOOK_SECRET'),
    },
    coinbase: {
      key: env('COINBASE_COMMERCE_API_KEY'),
      secret: env('COINBASE_COMMERCE_WEBHOOK_SECRET'),
    },
    opennode: { key: env('OPENNODE_API_KEY') },
    onchain: {
      xpub: env('BTC_ONCHAIN_XPUB'),
      network: env('BTC_ONCHAIN_NETWORK') || 'mainnet',
      confirmations: Math.max(0, Number(env('BTC_ONCHAIN_CONFIRMATIONS')) || 2),
      api: (env('BTC_ONCHAIN_API') || 'https://mempool.space/api').replace(/\/+$/, ''),
    },
  };
}

function availableProviders() {
  const c = config();
  const out = [];
  if (c.btcpay.url && c.btcpay.store && c.btcpay.key) out.push('btcpay');
  if (c.coinbase.key) out.push('coinbase');
  if (c.opennode.key) out.push('opennode');
  if (c.onchain.xpub) out.push('onchain');
  return out;
}

function chosenProvider() {
  const forced = env('BTC_PROVIDER').toLowerCase();
  const avail = availableProviders();
  if (forced && avail.includes(forced)) return forced;
  return avail[0] || null;
}

// Public status for the API and the plans page. Provider NAMES and a boolean
// only — never a key, a token or the xpub.
function status() {
  const c = config();
  const avail = availableProviders();
  return {
    configured: avail.length > 0,
    providers: avail,
    provider: chosenProvider(),
    onchain: avail.includes('onchain')
      ? { network: c.onchain.network, confirmations: c.onchain.confirmations }
      : null,
    webhook: { btcpay: !!c.btcpay.secret, coinbase: !!c.coinbase.secret, opennode: !!c.opennode.key },
  };
}

// ── small helpers ────────────────────────────────────────────────────────────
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

function getInvoice(id) {
  return loadInvoices().invoices[String(id || '')] || null;
}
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

function btcPriceUsd() {
  try {
    const ms = require('./marketStats');
    const s = ms.summary();
    if (s && Number(s.btcPriceUsd) > 0) return Number(s.btcPriceUsd);
  } catch (_) { /* fall through */ }
  return null;
}

function roundBtc(v) { return Math.round(v * 1e8) / 1e8; }

// ── on-chain address allocation ──────────────────────────────────────────────
function nextAddress() {
  const xpub = config().onchain.xpub;
  if (!xpub) throw new Error('on-chain provider is not configured (BTC_ONCHAIN_XPUB)');
  const cursor = readJson(CURSOR_FILE, { next: 0 });
  const index = Number(cursor && cursor.next) >= 0 ? Number(cursor.next) : 0;
  const derived = btcHd.deriveAddress(xpub, 0, index);
  // Persist the cursor BEFORE the invoice is returned, so a crash can never
  // hand the same address to two customers.
  writeJsonAtomic(CURSOR_FILE, { next: index + 1, updatedAt: new Date().toISOString() });
  return { ...derived, index };
}

// ── provider create ─────────────────────────────────────────────────────────
async function createInvoice({ plan, price, amountCents, currency = 'usd', user, email, origin, description }) {
  const provider = chosenProvider();
  if (!provider) {
    const err = new Error('Bitcoin payments are not configured. Set BTCPAY_* , COINBASE_COMMERCE_* , OPENNODE_API_KEY or BTC_ONCHAIN_XPUB.');
    err.code = 'not_configured';
    throw err;
  }
  const amountUsd = Number(amountCents) / 100;
  if (!(amountUsd > 0)) { const e = new Error('amount must be greater than zero'); e.code = 'bad_amount'; throw e; }

  const id = 'btc_' + crypto.randomBytes(12).toString('hex');
  const now = Date.now();
  const base = {
    id,
    provider,
    providerInvoiceId: null,
    planId: plan.id,
    priceId: price.id,
    billingCycle: price.billingCycle || 'monthly',
    amountUsd,
    amountBtc: null,
    currency: String(currency || 'usd').toLowerCase(),
    userId: user ? user.id : null,
    email: user ? (user.email || null) : (email ? String(email).trim().toLowerCase() : null),
    payUrl: null,
    address: null,
    addressPath: null,
    status: 'pending',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + DEFAULT_TTL_MS).toISOString(),
    paidAt: null,
    txid: null,
    confirmations: 0,
    applied: false,
    description: description || `${plan.name} — ${price.name || price.billingCycle || 'plan'}`,
  };

  let created;
  if (provider === 'btcpay') created = await btcpayCreate(base, origin);
  else if (provider === 'coinbase') created = await coinbaseCreate(base, origin);
  else if (provider === 'opennode') created = await opennodeCreate(base, origin);
  else if (provider === 'onchain') created = onchainCreate(base);
  else throw new Error(`unknown provider ${provider}`);

  const invoice = { ...base, ...created };
  const store = loadInvoices();
  store.invoices[invoice.id] = invoice;
  saveInvoices(store);
  return invoice;
}

async function btcpayCreate(base, origin) {
  const c = config().btcpay;
  const body = {
    amount: Number(base.amountUsd).toFixed(2),
    currency: String(base.currency || 'usd').toUpperCase(),
    metadata: { invoiceId: base.id, planId: base.planId, priceId: base.priceId, billingCycle: base.billingCycle },
    checkout: { redirectURL: `${origin || ''}/plans?checkout=btc&invoice=${base.id}`, redirectAutomatically: true },
  };
  const inv = await httpJson(`${c.url}/api/v1/stores/${encodeURIComponent(c.store)}/invoices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `token ${c.key}` },
    body: JSON.stringify(body),
  });
  return { providerInvoiceId: inv.id, payUrl: inv.checkoutLink || `${c.url}/i/${inv.id}`, providerStatus: inv.status };
}

async function coinbaseCreate(base, origin) {
  const c = config().coinbase;
  const body = {
    name: base.description,
    description: `HaksterAI — ${base.planId}`,
    pricing_type: 'fixed_price',
    local_price: { amount: Number(base.amountUsd).toFixed(2), currency: String(base.currency || 'usd').toUpperCase() },
    metadata: { invoiceId: base.id, planId: base.planId, priceId: base.priceId, billingCycle: base.billingCycle },
    redirect_url: `${origin || ''}/plans?checkout=btc&invoice=${base.id}`,
    cancel_url: `${origin || ''}/plans?checkout=btc_cancelled`,
  };
  const res = await httpJson('https://api.commerce.coinbase.com/charges', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CC-Api-Key': c.key, 'X-CC-Version': '2018-03-22' },
    body: JSON.stringify(body),
  });
  const d = res && res.data ? res.data : {};
  return { providerInvoiceId: d.code || d.id, payUrl: d.hosted_url || null, providerStatus: (d.timeline && d.timeline[0] && d.timeline[0].status) || 'NEW' };
}

async function opennodeCreate(base, origin) {
  const c = config().opennode;
  const body = {
    amount: Number(base.amountUsd).toFixed(2),
    currency: String(base.currency || 'usd').toUpperCase(),
    description: base.description,
    callback_url: `${origin || ''}/api/btc/webhook`,
    success_url: `${origin || ''}/plans?checkout=btc&invoice=${base.id}`,
    auto_shutdown_time: 30,
  };
  const res = await httpJson('https://api.opennode.com/v1/charges', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: c.key },
    body: JSON.stringify(body),
  });
  const d = res && res.data ? res.data : {};
  return { providerInvoiceId: d.id, payUrl: d.hosted_checkout_url || null, providerStatus: d.status || 'unpaid' };
}

function onchainCreate(base) {
  const price = btcPriceUsd();
  if (!(price > 0)) {
    const err = new Error('BTC price is not available yet; try again in a moment');
    err.code = 'no_price';
    throw err;
  }
  const alloc = nextAddress();
  const amountBtc = roundBtc((base.amountUsd / price) * PRICE_BUFFER);
  return {
    providerInvoiceId: alloc.address,
    address: alloc.address,
    addressPath: alloc.path,
    addressIndex: alloc.index,
    network: alloc.network,
    amountBtc,
    priceUsd: price,
    payUrl: null,
  };
}

// ── webhook verification + normalisation ────────────────────────────────────
function timingSafeEqualHex(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (_) { return false; }
}

/**
 * Verify a provider webhook and normalise it. Returns
 *   { ok, provider, providerInvoiceId, type }  where type ∈ paid|expired|processing|ignored
 * and nothing else from the body is trusted. `rawBody` must be the untouched
 * request body (Buffer) — the route uses express.raw for exactly this.
 */
function verifyWebhook({ headers = {}, rawBody }) {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '');
  const c = config();

  // BTCPay: header btcpay-sig = "sha256=<hex HMAC-SHA256(secret, rawBody)>"
  const btcpaySig = headers['btcpay-sig'] || headers['BTCPay-Sig'];
  if (btcpaySig && c.btcpay.secret) {
    const expected = 'sha256=' + crypto.createHmac('sha256', c.btcpay.secret).update(body).digest('hex');
    if (!timingSafeEqualHex(btcpaySig, expected)) return { ok: false, provider: 'btcpay', error: 'bad signature' };
    let payload = {};
    try { payload = JSON.parse(body.toString('utf8')); } catch (_) { return { ok: false, provider: 'btcpay', error: 'bad json' }; }
    const type = payload.type === 'InvoiceSettled' ? 'paid'
      : payload.type === 'InvoiceExpired' || payload.type === 'InvoiceInvalid' ? 'expired'
      : payload.type === 'InvoiceProcessing' || payload.type === 'InvoicePaymentSettled' ? 'processing'
      : 'ignored';
    return { ok: true, provider: 'btcpay', providerInvoiceId: String(payload.invoiceId || payload.data?.id || ''), type };
  }

  // Coinbase Commerce: header x-cc-webhook-signature = hex HMAC-SHA256(secret, rawBody)
  const cbSig = headers['x-cc-webhook-signature'] || headers['X-CC-Webhook-Signature'];
  if (cbSig && c.coinbase.secret) {
    const expected = crypto.createHmac('sha256', c.coinbase.secret).update(body).digest('hex');
    if (!timingSafeEqualHex(cbSig, expected)) return { ok: false, provider: 'coinbase', error: 'bad signature' };
    let payload = {};
    try { payload = JSON.parse(body.toString('utf8')); } catch (_) { return { ok: false, provider: 'coinbase', error: 'bad json' }; }
    const ev = payload.event || {};
    const type = ev.type === 'charge:confirmed' || ev.type === 'charge:resolved' ? 'paid'
      : ev.type === 'charge:failed' || ev.type === 'charge:delayed' ? 'processing'
      : ev.type === 'charge:pending' ? 'processing'
      : 'ignored';
    return { ok: true, provider: 'coinbase', providerInvoiceId: String(ev.data?.code || ev.data?.id || ''), type };
  }

  // OpenNode: body.hashed_order = hex HMAC-SHA256(apiKey, body.id) — no header.
  if (c.opennode.key) {
    let payload = {};
    try { payload = JSON.parse(body.toString('utf8')); } catch (_) { return { ok: false, provider: 'opennode', error: 'bad json' }; }
    if (payload && payload.id && payload.hashed_order) {
      const expected = crypto.createHmac('sha256', c.opennode.key).update(String(payload.id)).digest('hex');
      if (!timingSafeEqualHex(payload.hashed_order, expected)) return { ok: false, provider: 'opennode', error: 'bad signature' };
      const type = payload.status === 'paid' ? 'paid' : payload.status === 'expired' ? 'expired' : 'processing';
      return { ok: true, provider: 'opennode', providerInvoiceId: String(payload.id), type };
    }
  }

  return { ok: false, provider: null, error: 'no matching provider signature' };
}

// ── reconcile (poll a pending invoice) ──────────────────────────────────────
async function reconcile(id) {
  const inv = getInvoice(id);
  if (!inv || inv.status !== 'pending') return inv;
  if (inv.expiresAt && Date.now() > new Date(inv.expiresAt).getTime() && inv.provider === 'btcpay') {
    // BTCPay expires on its own; let the poll below confirm. Others expire below.
  }
  try {
    if (inv.provider === 'onchain') return await reconcileOnchain(inv);
    if (inv.provider === 'btcpay') return await reconcileBtcpay(inv);
    if (inv.provider === 'coinbase') return await reconcileCoinbase(inv);
    if (inv.provider === 'opennode') return await reconcileOpennode(inv);
  } catch (err) {
    return updateInvoice(inv.id, { lastCheckError: String(err.message || err).slice(0, 160) });
  }
  return inv;
}

async function reconcileOnchain(inv) {
  const c = config().onchain;
  const utxos = await httpJson(`${c.api}/address/${inv.providerInvoiceId}/utxos`, { timeoutMs: 10000 })
    .catch(() => null) || [];
  const list = Array.isArray(utxos) ? utxos : [];
  const needSats = Math.round(Number(inv.amountBtc) * 1e8);
  let confirmed = 0, pending = 0, txid = null;
  for (const u of list) {
    const v = Number(u.value) || 0;
    if (u.status && u.status.confirmed) { confirmed += v; if (!txid) txid = u.txid; }
    else pending += v;
  }
  const nowExpired = inv.expiresAt && Date.now() > new Date(inv.expiresAt).getTime();
  if (confirmed >= needSats && needSats > 0) {
    return updateInvoice(inv.id, { status: 'paid', paidAt: new Date().toISOString(), txid, amountBtcSeen: roundBtc(confirmed / 1e8), confirmations: c.confirmations });
  }
  if (pending >= needSats && needSats > 0) {
    return updateInvoice(inv.id, { confirmations: 0, seenUnconfirmed: roundBtc(pending / 1e8), txid: txid || inv.txid });
  }
  if (nowExpired) return updateInvoice(inv.id, { status: 'expired' });
  return inv;
}

async function reconcileBtcpay(inv) {
  const c = config().btcpay;
  const res = await httpJson(`${c.url}/api/v1/stores/${encodeURIComponent(c.store)}/invoices/${encodeURIComponent(inv.providerInvoiceId)}`, {
    headers: { Authorization: `token ${c.key}` },
  });
  const s = String(res && res.status || '');
  if (s === 'Settled') return updateInvoice(inv.id, { status: 'paid', paidAt: new Date().toISOString() });
  if (s === 'Expired' || s === 'Invalid') return updateInvoice(inv.id, { status: 'expired' });
  return inv;
}

async function reconcileCoinbase(inv) {
  const c = config().coinbase;
  const res = await httpJson(`https://api.commerce.coinbase.com/charges/${encodeURIComponent(inv.providerInvoiceId)}`, {
    headers: { 'X-CC-Api-Key': c.key, 'X-CC-Version': '2018-03-22' },
  });
  const timeline = (res && res.data && res.data.timeline) || [];
  const last = timeline.length ? String(timeline[timeline.length - 1].status || '') : '';
  if (last === 'COMPLETED' || last === 'RESOLVED') return updateInvoice(inv.id, { status: 'paid', paidAt: new Date().toISOString() });
  if (last === 'EXPIRED' || last === 'CANCELED' || last === 'UNRESOLVED') return updateInvoice(inv.id, { status: 'expired' });
  return inv;
}

async function reconcileOpennode(inv) {
  const c = config().opennode;
  const res = await httpJson(`https://api.opennode.com/v1/charge/${encodeURIComponent(inv.providerInvoiceId)}`, {
    headers: { Authorization: c.key },
  });
  const s = String(res && res.data && res.data.status || '');
  if (s === 'paid') return updateInvoice(inv.id, { status: 'paid', paidAt: new Date().toISOString() });
  if (s === 'expired') return updateInvoice(inv.id, { status: 'expired' });
  return inv;
}

// Mark a verified webhook paid. Amount is NOT taken from the body — the invoice
// was created by us with a fixed amount, and the signature proved the provider.
function markPaid(invoiceId, extra = {}) {
  return updateInvoice(invoiceId, { status: 'paid', paidAt: new Date().toISOString(), ...extra });
}
function markStatus(invoiceId, status, extra = {}) {
  return updateInvoice(invoiceId, { status, ...extra });
}

// ── background reconciler (on-chain has no webhook) ─────────────────────────
function startReconciler({ onPaid, intervalMs = 60 * 1000 } = {}) {
  if (process.env.BTC_RECONCILE === 'off') return { running: false, disabled: true };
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
  startReconciler._timer = setTimeout(tick, 15 * 1000);
  if (typeof startReconciler._timer.unref === 'function') startReconciler._timer.unref();
  return { running: true, intervalMs };
}

function stopReconciler() {
  if (startReconciler._timer) { clearTimeout(startReconciler._timer); startReconciler._timer = null; }
}

module.exports = {
  config,
  status,
  availableProviders,
  chosenProvider,
  createInvoice,
  verifyWebhook,
  reconcile,
  markPaid,
  markStatus,
  getInvoice,
  findInvoice: getInvoice,
  findByProviderId,
  listPending,
  updateInvoice,
  startReconciler,
  stopReconciler,
  DATA_DIR,
  INVOICE_FILE,
};
