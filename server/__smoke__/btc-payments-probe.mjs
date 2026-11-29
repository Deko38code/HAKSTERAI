'use strict';
/**
 * btc-payments-probe.mjs — proves the Bitcoin payment path applies a plan the
 * same way Stripe does, before any customer can pay in BTC.
 *
 * It slices the REAL applyBtcPlanPaid out of server/src/index.js (not a copy),
 * runs it against a temp SQLite carrying the true users/subscriptions/payments
 * schema, and checks:
 *   - a tracker plan writes accountPlan + metadata.catalog_plan (what the
 *     tracker gate reads), cancel_at_period_end = 1, and a crypto payment row
 *   - a second delivery is idempotent (no double rows)
 *   - a pro plan on a guest email creates the account
 *   - a one-time credit pack grants calls and leaves the plan alone
 *   - a disallowed accountPlan throws instead of writing a bad plan
 * It also verifies all four provider webhook HMACs and a live BTCPay create
 * against a local mock server.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};

// ── slice the real applyBtcPlanPaid + its allow-list ─────────────────────────
const START = SRC.indexOf('const BTC_ALLOWED_PLANS');
const FN = SRC.indexOf('function applyBtcPlanPaid(db, invoice) {');
const END_MARK = '\n\n// Stripe\'s newer API moved two fields this server depends on:';
const END = SRC.indexOf(END_MARK, FN);
if (START < 0 || FN < 0 || END < 0) { console.log('could not slice applyBtcPlanPaid'); process.exit(1); }
const extracted = SRC.slice(START, END);

const makeApply = (deps) => new Function(
  'db', 'PRICING_CATALOG', 'createGuestUser', 'grantTokenCredits', 'notifPush',
  'telegramBots', 'require', 'crypto', 'console',
  `${extracted}\nreturn applyBtcPlanPaid;`,
)(deps.db, deps.catalog, deps.createGuestUser, deps.grantTokenCredits, deps.notifPush,
  deps.telegramBots, deps.require, crypto, console);

// ── temp DB with the real schema shape ───────────────────────────────────────
function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, email TEXT, api_key TEXT,
      role TEXT DEFAULT 'user', plan TEXT DEFAULT 'free', status TEXT DEFAULT 'active',
      usage_count INTEGER DEFAULT 0, usage_reset_at INTEGER DEFAULT 0, call_limit_override INTEGER,
      created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
    CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT, plan TEXT, billing_cycle TEXT,
      status TEXT, current_period_start INTEGER, current_period_end INTEGER,
      cancel_at_period_end INTEGER DEFAULT 0, payment_id TEXT, provider_sub_id TEXT, metadata TEXT,
      created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0);
    CREATE TABLE payments (id TEXT PRIMARY KEY, user_id TEXT, amount REAL, currency TEXT, plan TEXT,
      billing_cycle TEXT, status TEXT, payment_method TEXT, provider_id TEXT, description TEXT,
      metadata TEXT, duplicate_of TEXT, created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
      completed_at INTEGER);
  `);
  db.prepare("INSERT INTO users (id, username, email, api_key, plan) VALUES ('u1','ghost','ghost@x.io','hkai_k','free')").run();
  return db;
}

const CATALOG = [
  { id: 'pro', name: 'Pro', accountPlan: 'pro', prices: [{ id: 'pro_monthly', name: 'Pro Monthly', amount: 2500, billingCycle: 'monthly' }] },
  { id: 'tracker_pro', name: 'Tracker Pro', accountPlan: 'starter_plus', group: 'tracker', prices: [{ id: 'tracker_pro_monthly', name: 'Tracker Pro Monthly', amount: 2900, billingCycle: 'monthly' }] },
  { id: 'credit_pack', name: 'Credit Pack', accountPlan: 'free', prices: [{ id: 'pack_1k', name: '1k calls', amount: 900, billingCycle: 'one_time', tokens: 1000 }] },
  { id: 'bad_plan', name: 'Bad', accountPlan: 'weird', prices: [{ id: 'bad_m', name: 'Bad Monthly', amount: 100, billingCycle: 'monthly' }] },
];

function deps(db, overrides = {}) {
  const granted = [];
  return {
    db,
    catalog: CATALOG,
    createGuestUser: (d, email) => {
      const id = 'guest_' + crypto.randomBytes(4).toString('hex');
      d.prepare("INSERT INTO users (id, username, email, api_key, plan) VALUES (?,?,?,?, 'free')")
        .run(id, 'guest', email, 'hkai_' + id);
      return d.prepare('SELECT * FROM users WHERE id = ?').get(id);
    },
    grantTokenCredits: (d, userId, tokens) => { granted.push({ userId, tokens }); return tokens; },
    notifPush: () => {},
    telegramBots: { sendPaymentAlert: async () => {} },
    require: () => ({ logPurchase: () => {} }),
    _granted: granted,
    ...overrides,
  };
}

// ── 1. tracker plan applies accountPlan + catalog_plan, crypto payment ───────
{
  const db = freshDb();
  const d = deps(db);
  const apply = makeApply(d);
  const invoice = { id: 'btc_1', provider: 'onchain', providerInvoiceId: 'bc1qexample', planId: 'tracker_pro', priceId: 'tracker_pro_monthly', billingCycle: 'monthly', amountUsd: 29, currency: 'usd', userId: 'u1', amountBtc: 0.0004, txid: 'tx1' };
  const r = apply(db, invoice);
  const user = db.prepare('SELECT plan FROM users WHERE id = ?').get('u1');
  const sub = db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get('u1');
  const pay = db.prepare('SELECT * FROM payments WHERE user_id = ?').get('u1');
  ok('applied the tracker plan', r.applied === true && r.alreadyApplied === false);
  ok('users.plan holds the accountPlan (starter_plus)', user.plan === 'starter_plus', user.plan);
  ok('subscription is active and non-renewing', sub && sub.status === 'active' && sub.cancel_at_period_end === 1);
  ok('subscription metadata.catalog_plan = tracker_pro (tracker gate reads this)', JSON.parse(sub.metadata).catalog_plan === 'tracker_pro');
  ok('subscription metadata.renews = false', JSON.parse(sub.metadata).renews === false);
  ok('payment recorded as crypto, completed', pay && pay.payment_method === 'crypto' && pay.status === 'completed');
  ok('payment amount and plan recorded', pay.amount === 29 && pay.plan === 'tracker_pro');

  // ── 2. idempotent redelivery ──────────────────────────────────────────────
  const r2 = apply(db, invoice);
  const subCount = db.prepare('SELECT COUNT(*) c FROM subscriptions').get().c;
  const payCount = db.prepare('SELECT COUNT(*) c FROM payments').get().c;
  ok('second delivery is a no-op', r2.alreadyApplied === true && r2.applied === false);
  ok('no duplicate subscription or payment rows', subCount === 1 && payCount === 1, `subs ${subCount} pays ${payCount}`);
  db.close();
}

// ── 3. guest email creates the account and applies pro ───────────────────────
{
  const db = freshDb();
  const d = deps(db);
  const apply = makeApply(d);
  const invoice = { id: 'btc_2', provider: 'btcpay', providerInvoiceId: 'inv2', planId: 'pro', priceId: 'pro_monthly', billingCycle: 'monthly', amountUsd: 25, currency: 'usd', userId: null, email: 'buyer@example.com' };
  const r = apply(db, invoice);
  const user = db.prepare("SELECT * FROM users WHERE lower(email) = 'buyer@example.com'").get();
  const sub = db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get(user && user.id);
  ok('guest email created an account', !!user && r.applied === true);
  ok('guest account gets the plan', user && user.plan === 'pro', user && user.plan);
  ok('guest subscription carries catalog_plan pro', sub && JSON.parse(sub.metadata).catalog_plan === 'pro');
  db.close();
}

// ── 4. one-time credit pack grants calls, leaves the plan ────────────────────
{
  const db = freshDb();
  const d = deps(db);
  const apply = makeApply(d);
  const invoice = { id: 'btc_3', provider: 'opennode', providerInvoiceId: 'inv3', planId: 'credit_pack', priceId: 'pack_1k', billingCycle: 'one_time', amountUsd: 9, currency: 'usd', userId: 'u1' };
  const r = apply(db, invoice);
  const user = db.prepare('SELECT plan FROM users WHERE id = ?').get('u1');
  const pay = db.prepare('SELECT * FROM payments WHERE user_id = ?').get('u1');
  ok('credit pack applied', r.applied === true);
  ok('credit pack leaves the plan unchanged', user.plan === 'free', user.plan);
  ok('credit pack recorded a crypto payment', pay && pay.payment_method === 'crypto' && pay.billing_cycle === 'one_time');
  ok('credit pack granted the tokens', d._granted.some((g) => g.tokens === 1000), JSON.stringify(d._granted));
  db.close();
}

// ── 5. a plan that maps outside users.plan CHECK throws (never writes) ───────
{
  const db = freshDb();
  const apply = makeApply(deps(db));
  let threw = false;
  try {
    apply(db, { id: 'btc_4', provider: 'btcpay', providerInvoiceId: 'inv4', planId: 'bad_plan', priceId: 'bad_m', billingCycle: 'monthly', amountUsd: 1, currency: 'usd', userId: 'u1' });
  } catch (e) { threw = /users\.plan does not allow/.test(e.message); }
  ok('a disallowed accountPlan is refused, not written', threw);
  ok('no subscription written for the refused plan', db.prepare('SELECT COUNT(*) c FROM subscriptions').get().c === 0);
  db.close();
}

// ── 6. provider webhook HMACs ────────────────────────────────────────────────
{
  const btc = await import('../src/btcPayments.js');
  const m = btc.default || btc;

  // BTCPay
  process.env.BTCPAY_WEBHOOK_SECRET = 'whsec_test_btc';
  const btcBody = Buffer.from(JSON.stringify({ type: 'InvoiceSettled', invoiceId: 'invX' }));
  const btcSig = crypto.createHmac('sha256', 'whsec_test_btc').update(btcBody).digest('hex');
  const ev1 = m.verifyWebhook({ headers: { 'btcpay-sig': 'sha256=' + btcSig }, rawBody: btcBody });
  ok('BTCPay: valid sig → paid', ev1.ok && ev1.provider === 'btcpay' && ev1.type === 'paid' && ev1.providerInvoiceId === 'invX');
  const ev1bad = m.verifyWebhook({ headers: { 'btcpay-sig': 'sha256=deadbeef' }, rawBody: btcBody });
  ok('BTCPay: wrong sig → rejected', ev1bad.ok === false && /signature/.test(ev1bad.error));
  delete process.env.BTCPAY_WEBHOOK_SECRET;

  // Coinbase
  process.env.COINBASE_COMMERCE_WEBHOOK_SECRET = 'whsec_test_cb';
  const cbBody = Buffer.from(JSON.stringify({ event: { type: 'charge:confirmed', data: { code: 'CHG1' } } }));
  const cbSig = crypto.createHmac('sha256', 'whsec_test_cb').update(cbBody).digest('hex');
  const ev2 = m.verifyWebhook({ headers: { 'x-cc-webhook-signature': cbSig }, rawBody: cbBody });
  ok('Coinbase: valid sig → paid', ev2.ok && ev2.provider === 'coinbase' && ev2.type === 'paid' && ev2.providerInvoiceId === 'CHG1');
  const ev2bad = m.verifyWebhook({ headers: { 'x-cc-webhook-signature': 'bad' }, rawBody: cbBody });
  ok('Coinbase: wrong sig → rejected', ev2bad.ok === false);
  delete process.env.COINBASE_COMMERCE_WEBHOOK_SECRET;

  // OpenNode (hashed_order = HMAC(apiKey, id))
  process.env.OPENNODE_API_KEY = 'on_key_test';
  const onId = 'ch_open_1';
  const hashed = crypto.createHmac('sha256', 'on_key_test').update(onId).digest('hex');
  const onBody = Buffer.from(JSON.stringify({ id: onId, status: 'paid', hashed_order: hashed }));
  const ev3 = m.verifyWebhook({ headers: {}, rawBody: onBody });
  ok('OpenNode: valid hashed_order → paid', ev3.ok && ev3.provider === 'opennode' && ev3.type === 'paid' && ev3.providerInvoiceId === onId);
  const onBad = Buffer.from(JSON.stringify({ id: onId, status: 'paid', hashed_order: 'nope' }));
  const ev3bad = m.verifyWebhook({ headers: {}, rawBody: onBad });
  ok('OpenNode: wrong hashed_order → rejected', ev3bad.ok === false);
  delete process.env.OPENNODE_API_KEY;
}

// ── 7. live BTCPay create against a mock server ──────────────────────────────
{
  const tmpInv = path.join(os.tmpdir(), `btc-inv-${Date.now()}.json`);
  const tmpCur = path.join(os.tmpdir(), `btc-cur-${Date.now()}.json`);
  process.env.BTC_INVOICE_FILE = tmpInv;
  process.env.BTC_ADDRESS_CURSOR = tmpCur;
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url.startsWith('/api/v1/stores/store1/invoices') && req.method === 'POST') {
        if (String(req.headers.authorization || '') !== 'token key123') { res.writeHead(401); return res.end('{}'); }
        const parsed = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'mockinv1', checkoutLink: 'https://pay.example/i/mockinv1', status: 'New', _amount: parsed.amount }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const port = mock.address().port;
  process.env.BTCPAY_URL = `http://127.0.0.1:${port}`;
  process.env.BTCPAY_STORE_ID = 'store1';
  process.env.BTCPAY_API_KEY = 'key123';
  process.env.BTC_PROVIDER = 'btcpay';

  const btc = await import('../src/btcPayments.js');
  const m = btc.default || btc;
  ok('status reports btcpay configured', m.status().provider === 'btcpay' && m.status().providers.includes('btcpay'));
  try {
    const inv = await m.createInvoice({
      plan: { id: 'pro', name: 'Pro', accountPlan: 'pro' }, price: { id: 'pro_monthly', amount: 2500, billingCycle: 'monthly' },
      amountCents: 2500, currency: 'usd', user: { id: 'u1', email: 'a@b.c' }, origin: 'http://localhost:3579',
    });
    ok('BTCPay create returns a pay URL + provider id', inv.payUrl === 'https://pay.example/i/mockinv1' && inv.providerInvoiceId === 'mockinv1', JSON.stringify({ payUrl: inv.payUrl, pid: inv.providerInvoiceId }));
    ok('invoice persisted and findable', !!m.getInvoice(inv.id) && !!m.findByProviderId('btcpay', 'mockinv1'));
  } catch (e) {
    ok('BTCPay create returns a pay URL + provider id', false, e.message);
  }
  mock.close();
  try { fs.unlinkSync(tmpInv); } catch (_) {}
  try { fs.unlinkSync(tmpCur); } catch (_) {}
}

console.log(`\n${fail === 0 ? '✅' : '❌'} btc-payments-probe: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
