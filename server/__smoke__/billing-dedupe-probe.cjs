'use strict';
/**
 * billing-dedupe-probe — proves one charge = one payments row.
 *
 * The failure this pins (2026-12-19): `checkout.session.completed` awaits
 * `stripe.subscriptions.retrieve` before inserting, so `invoice.payment_succeeded`
 * for the same first invoice can run its whole check+insert first. Both then
 * insert, because the checkout branch only deduped on `provider_id = session.id`
 * and the invoice branch only on `description = 'Stripe renewal'`. Result: two
 * completed rows for one $3 charge.
 *
 * The probe:
 *   1. asserts the fixed guard clauses are still present in server/src/index.js
 *      (a later edit that drops one fails here rather than in production);
 *   2. runs the two exact guard shapes against an in-memory payments table in
 *      BOTH arrival orders, plus a redelivery of each event, and asserts
 *      exactly one completed, non-duplicate row every time.
 *
 * The SQL below is the same check+insert the handlers run; only the receipt id
 * and description are parameterised so the probe owns them.
 *
 * Run: node server/__smoke__/billing-dedupe-probe.cjs
 */

const fs = require('fs');
const path = require('path');
const Database = require(path.join(__dirname, '..', 'node_modules', 'better-sqlite3'));

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

// ── 1. the guards are in the live source ──────────────────────────────────
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8');

check(
  'checkout insert skips when a payment already exists for the subscription',
  /WHERE NOT EXISTS \(SELECT 1 FROM payments WHERE provider_id = \?\)\s*\n\s*AND NOT EXISTS \(SELECT 1 FROM payments/.test(src) &&
  /'%"stripe_subscription_id":"' \+ subId \+ '"%'/.test(src),
);

check(
  'invoice insert skips when this invoice id is already recorded',
  /invoiceRowAlreadyRecorded = db\.prepare\(\s*"SELECT id FROM payments WHERE status = 'completed' AND COALESCE\(duplicate_of, ''\) = '' AND provider_id = \?"/.test(src),
);

check(
  'first invoice is written as a checkout, not a renewal',
  /paymentDescription = isInitialInvoice \? 'Stripe checkout' : 'Stripe renewal'/.test(src),
);

// ── 2. both arrival orders, against a real table ──────────────────────────
const SCHEMA = `
  CREATE TABLE payments (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    amount REAL,
    currency TEXT,
    plan TEXT,
    billing_cycle TEXT,
    status TEXT,
    payment_method TEXT,
    provider_id TEXT,
    description TEXT,
    metadata TEXT,
    completed_at INTEGER,
    duplicate_of TEXT
  );`;

const SUB = 'sub_probe_1';
const SESSION = 'cs_probe_1';
const INVOICE = 'in_probe_1';
const USER = 'user_probe_1';

// checkout.session.completed — the shape after the fix.
function checkoutInsert(db, receiptId) {
  return db.prepare(`INSERT INTO payments (id, user_id, amount, currency, plan, billing_cycle, status, payment_method, provider_id, description, metadata, completed_at)
    SELECT ?, ?, ?, ?, ?, ?, 'completed', 'stripe', ?, ?, ?, unixepoch()
    WHERE NOT EXISTS (SELECT 1 FROM payments WHERE provider_id = ?)
      AND NOT EXISTS (SELECT 1 FROM payments
                       WHERE status = 'completed' AND COALESCE(duplicate_of, '') = ''
                         AND metadata LIKE ?)`)
    .run(receiptId, USER, 3, 'usd', 'lite', 'monthly', SESSION, 'Stripe checkout',
      JSON.stringify({ stripe_session_id: SESSION, stripe_subscription_id: SUB, stripe_customer_id: 'cus_probe', kind: 'checkout' }),
      SESSION, '%"stripe_subscription_id":"' + SUB + '"%');
}

// invoice.payment_succeeded — the shape after the fix.
function invoiceInsert(db, receiptId, { initial }) {
  const rowRecorded = db.prepare(
    "SELECT id FROM payments WHERE status = 'completed' AND COALESCE(duplicate_of, '') = '' AND provider_id = ?",
  ).get(INVOICE);
  const checkoutRecorded = initial
    ? db.prepare("SELECT id FROM payments WHERE status = 'completed' AND COALESCE(duplicate_of, '') = '' AND description = 'Stripe checkout' AND metadata LIKE ?")
        .get('%"stripe_subscription_id":"' + SUB + '"%')
    : null;
  if (rowRecorded || checkoutRecorded) return { changes: 0 };
  return db.prepare(`INSERT INTO payments (id, user_id, amount, currency, plan, billing_cycle, status, payment_method, provider_id, description, metadata, completed_at)
    SELECT ?, ?, ?, ?, ?, ?, 'completed', 'stripe', ?, ?, ?, unixepoch()
    WHERE NOT EXISTS (SELECT 1 FROM payments WHERE provider_id = ?)`)
    .run(receiptId, USER, 3, 'usd', 'lite', 'monthly', INVOICE,
      initial ? 'Stripe checkout' : 'Stripe renewal',
      JSON.stringify({ stripe_invoice_id: INVOICE, stripe_subscription_id: SUB, stripe_customer_id: 'cus_probe', kind: initial ? 'checkout' : 'renewal' }),
      INVOICE);
}

function counted(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'completed' AND COALESCE(duplicate_of, '') = ''").get().n;
}

// Order A: the normal path — checkout lands first, first invoice follows.
{
  const db = new Database(':memory:');
  db.exec(SCHEMA);
  const a = checkoutInsert(db, 'rcpt_checkout');
  const b = invoiceInsert(db, 'rcpt_invoice', { initial: true });
  // both events redelivered
  const a2 = checkoutInsert(db, 'rcpt_checkout_2');
  const b2 = invoiceInsert(db, 'rcpt_invoice_2', { initial: true });
  check('checkout-first: checkout row inserted', a.changes === 1);
  check('checkout-first: first invoice suppressed', b.changes === 0);
  check('checkout-first: redelivery writes nothing (checkout)', a2.changes === 0);
  check('checkout-first: redelivery writes nothing (invoice)', b2.changes === 0);
  check('checkout-first: exactly one completed row', counted(db) === 1, 'got ' + counted(db));
  db.close();
}

// Order B: the race — the invoice handler wins while checkout awaits.
{
  const db = new Database(':memory:');
  db.exec(SCHEMA);
  const b = invoiceInsert(db, 'rcpt_invoice', { initial: true });
  const a = checkoutInsert(db, 'rcpt_checkout');
  const b2 = invoiceInsert(db, 'rcpt_invoice_2', { initial: true });
  const a2 = checkoutInsert(db, 'rcpt_checkout_2');
  check('invoice-first: first invoice recorded', b.changes === 1);
  check('invoice-first: checkout suppressed', a.changes === 0);
  check('invoice-first: redelivery writes nothing (invoice)', b2.changes === 0);
  check('invoice-first: redelivery writes nothing (checkout)', a2.changes === 0);
  check('invoice-first: exactly one completed row', counted(db) === 1, 'got ' + counted(db));
  check('invoice-first: the single row is labelled a checkout',
    db.prepare('SELECT description FROM payments').get().description === 'Stripe checkout');
  db.close();
}

// A real month-two renewal must still record.
{
  const db = new Database(':memory:');
  db.exec(SCHEMA);
  checkoutInsert(db, 'rcpt_checkout');
  invoiceInsert(db, 'rcpt_invoice_initial', { initial: true });
  const renewal = db.prepare(`INSERT INTO payments (id, user_id, amount, currency, plan, billing_cycle, status, payment_method, provider_id, description, metadata, completed_at)
    SELECT ?, ?, ?, ?, ?, ?, 'completed', 'stripe', ?, ?, ?, unixepoch()
    WHERE NOT EXISTS (SELECT 1 FROM payments WHERE provider_id = ?)`)
    .run('rcpt_renewal', USER, 3, 'usd', 'lite', 'monthly', 'in_probe_month2', 'Stripe renewal',
      JSON.stringify({ stripe_invoice_id: 'in_probe_month2', stripe_subscription_id: SUB, kind: 'renewal' }), 'in_probe_month2');
  check('a genuine renewal still records', renewal.changes === 1);
  check('renewal leaves two rows: the sale and the renewal', counted(db) === 2, 'got ' + counted(db));
  db.close();
}

console.log(`\nbilling-dedupe-probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
