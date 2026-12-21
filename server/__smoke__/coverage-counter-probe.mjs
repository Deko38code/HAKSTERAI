#!/usr/bin/env node
// coverage-counter-probe — proves the paid-through counter.
//
// Why this exists (owner, 2026-12-21): a customer paid $3.45 and the account
// kept reading `past_due` — money collected, user still restricted, and nothing
// on screen answered "is this account paid, and until when?". The counter in
// server/src/coverage.js is that answer. These are the rules it must hold:
//
//   1. coverage only ever moves FORWARD (a redelivered or out-of-order event
//      can never shorten a period a customer paid for);
//   2. a payment recorded inside a subscription period covers to that period's
//      end (the date the NEXT charge is due);
//   3. a payment outside it buys its own cycle;
//   4. while coverage is in the future, the charge guard refuses;
//   5. `paidState` (accessGuard) honours the counter over a stale past_due mirror;
//   6. status rolls paid → due-soon → overdue, and an account with no payment
//      reads no-coverage rather than pretending.
//
// Runs entirely against an in-memory database; it never touches the live one.
// Run: node server/__smoke__/coverage-counter-probe.mjs
import Database from 'better-sqlite3';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const require = createRequire(path.join(ROOT, 'server/'));

const coverage = require(path.join(ROOT, 'server/src/coverage.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); }
};

const now = Math.floor(Date.now() / 1000);
const DAY = 86400;

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, email TEXT, api_key TEXT, role TEXT DEFAULT 'user', status TEXT DEFAULT 'active', plan TEXT DEFAULT 'free', created_at INTEGER DEFAULT (unixepoch()));
    CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT, plan TEXT, billing_cycle TEXT, status TEXT,
      current_period_start INTEGER, current_period_end INTEGER, cancel_at_period_end INTEGER DEFAULT 0,
      provider_sub_id TEXT, metadata TEXT, created_at INTEGER DEFAULT (unixepoch()));
    CREATE TABLE payments (id TEXT PRIMARY KEY, user_id TEXT, amount REAL DEFAULT 0, currency TEXT DEFAULT 'USD',
      plan TEXT, billing_cycle TEXT DEFAULT 'monthly', status TEXT DEFAULT 'completed', payment_method TEXT,
      provider_id TEXT, description TEXT, metadata TEXT, duplicate_of TEXT,
      created_at INTEGER DEFAULT (unixepoch()), completed_at INTEGER);
  `);
  return db;
}

// ── 1. record() only ever extends coverage ────────────────────────────────
console.log('— record() never shortens coverage —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u1', 'a@x.test', 'lite')").run();
  const first = coverage.record(db, {
    userId: 'u1', paidAt: now, paidThrough: now + 30 * DAY, amountCents: 300, currency: 'usd',
    paymentId: 'p1', invoiceId: 'in_1', source: 'stripe-renewal',
  });
  ok('first payment sets a future paid_through', first.paid_through === now + 30 * DAY, String(first.paid_through));

  const older = coverage.record(db, {
    userId: 'u1', paidAt: now - 5 * DAY, paidThrough: now + 1 * DAY, amountCents: 100,
    paymentId: 'p0', invoiceId: 'in_0', source: 'derived',
  });
  ok('an older/lesser payment cannot roll coverage back', older.paid_through === now + 30 * DAY, String(older.paid_through));

  const later = coverage.record(db, {
    userId: 'u1', paidAt: now, paidThrough: now + 60 * DAY, amountCents: 300,
    paymentId: 'p2', invoiceId: 'in_2', source: 'stripe-renewal',
  });
  ok('a later payment extends coverage', later.paid_through === now + 60 * DAY, String(later.paid_through));
  ok('last payment identity follows the newest payment', later.last_payment_id === 'p2', String(later.last_payment_id));
}

// ── 2. periodForInvoice: subscription period end is the next due date ─────
console.log('— periodForInvoice() —');
{
  const sub = { current_period_end: now + 30 * DAY, billing_cycle: 'monthly' };
  const p1 = coverage.periodForInvoice({ period_start: now - 30 * DAY, period_end: now }, sub);
  ok('subscription period end wins over the invoice period', p1.paidThrough === now + 30 * DAY, String(p1.paidThrough));

  const p2 = coverage.periodForInvoice({ period_start: now, period_end: now + 30 * DAY }, null);
  ok('a standalone invoice uses its own period', p2.paidThrough === now + 30 * DAY, String(p2.paidThrough));

  const p3 = coverage.periodForInvoice({}, null, { paidAt: now });
  ok('no period at all buys one monthly cycle', p3.paidThrough === now + 30 * DAY, String(p3.paidThrough));
}

// ── 3. derive(): a payment inside a period covers to its end ──────────────
console.log('— derive() from the recorded ledger —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u2', 'b@x.test', 'lite')").run();
  db.prepare(`INSERT INTO subscriptions (id, user_id, plan, billing_cycle, status, current_period_start, current_period_end, provider_sub_id)
              VALUES ('s1', 'u2', 'lite', 'monthly', 'past_due', ?, ?, 'sub_1')`).run(now - 1 * DAY, now + 29 * DAY);
  // The $3.45 case: a manual charge collected today, inside the current period.
  db.prepare(`INSERT INTO payments (id, user_id, amount, currency, plan, status, provider_id, description, created_at, completed_at)
              VALUES ('p1', 'u2', 3.45, 'usd', 'lite', 'completed', 'in_manual', 'Manual charge', ?, ?)`)
    .run(now - 100, now - 100);
  const d = coverage.derive(db, 'u2');
  ok('a payment inside the current period covers to the period end', d.paidThrough === now + 29 * DAY, String(d.paidThrough));
  ok('derive reports the payment amount in cents', d.amountCents === 345, String(d.amountCents));

  const cov = coverage.forUser('u2', db);
  ok('forUser falls back to derive when no row exists', cov.paidThrough === now + 29 * DAY, String(cov.paidThrough));
  ok('status reads paid', cov.status === 'paid', cov.status);
  ok('the guard blocks a second charge', coverage.guard(db, 'u2').blocked === true);
  ok('force overrides the guard', coverage.guard(db, 'u2', { force: true }).blocked === false);
}
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u3', 'c@x.test', 'lite')").run();
  db.prepare(`INSERT INTO subscriptions (id, user_id, plan, billing_cycle, status, current_period_start, current_period_end, provider_sub_id)
              VALUES ('s1', 'u3', 'lite', 'monthly', 'past_due', ?, ?, 'sub_1')`).run(now - 1 * DAY, now + 29 * DAY);
  // Paid BEFORE the current period started: it bought its own month, not this one.
  db.prepare(`INSERT INTO payments (id, user_id, amount, currency, plan, status, provider_id, description, created_at, completed_at)
              VALUES ('p0', 'u3', 3, 'usd', 'lite', 'completed', 'cs_1', 'Stripe checkout', ?, ?)`)
    .run(now - 32 * DAY, now - 32 * DAY);
  const d = coverage.derive(db, 'u3');
  ok('a payment before the period does not claim the current period', d.paidThrough === now - 32 * DAY + 30 * DAY, String(d.paidThrough));
  ok('expired coverage reads overdue', coverage.forUser('u3', db).status === 'overdue', coverage.forUser('u3', db).status);
}

// ── 4. duplicate receipts are not coverage ────────────────────────────────
console.log('— only real money counts —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u4', 'd@x.test', 'free')").run();
  db.prepare(`INSERT INTO payments (id, user_id, amount, status, provider_id, description, duplicate_of, created_at, completed_at)
              VALUES ('p1', 'u4', 3, 'completed', 'p_dup', 'Stripe renewal', 'p_real', ?, ?)`).run(now, now);
  ok('a duplicate receipt buys nothing', coverage.derive(db, 'u4') === null);
  ok('no payment reads no-coverage', coverage.forUser('u4', db).status === 'no-coverage');
  ok('the guard does not block without coverage', coverage.guard(db, 'u4').blocked === false);

  // POST /api/receipts lets an authenticated caller write its own "completed"
  // payment. That row is a receipt, not proof of money — it must never become
  // entitlement.
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u4b', 'd2@x.test', 'free')").run();
  db.prepare(`INSERT INTO payments (id, user_id, amount, status, provider_id, description, created_at, completed_at)
              VALUES ('p_self', 'u4b', 99, 'completed', NULL, 'self-declared', ?, ?)`).run(now, now);
  const selfPay = db.prepare("SELECT * FROM payments WHERE id = 'p_self'").get();
  ok('a self-declared receipt is not verifiable', coverage.isVerifiablePayment(selfPay) === false);
  ok('a self-declared receipt buys no coverage', coverage.derive(db, 'u4b') === null);
  ok('paidState cannot be self-granted through it', coverage.forUser('u4b', db).status === 'no-coverage');

  // A credit pack or a marketplace build moves real money but buys no term.
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u4c', 'd3@x.test', 'lite')").run();
  db.prepare(`INSERT INTO payments (id, user_id, amount, status, billing_cycle, provider_id, description, metadata, created_at, completed_at)
              VALUES ('p_pack', 'u4c', 5, 'completed', 'one_time', 'cs_pack', '500 AI calls — pack',
                      '{"stripe_session_id":"cs_pack","kind":"credit_pack"}', ?, ?)`).run(now, now);
  ok('a credit pack is not coverage', coverage.derive(db, 'u4c') === null);
  ok('a credit pack leaves the account not covered', coverage.forUser('u4c', db).status === 'no-coverage');
  db.prepare(`INSERT INTO subscriptions (id, user_id, plan, billing_cycle, status, current_period_start, current_period_end)
              VALUES ('s4c', 'u4c', 'lite', 'monthly', 'active', ?, ?)`).run(now - DAY, now + 29 * DAY);
  ok('a subscription row is reported beside the counter', coverage.forUser('u4c', db).subscriptionStatus === 'active');
  ok('a credit pack does not block the next real charge', coverage.guard(db, 'u4c').blocked === false);
}

// ── 5. backfill() is idempotent ───────────────────────────────────────────
console.log('— backfill() —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u5', 'e@x.test', 'lite')").run();
  db.prepare(`INSERT INTO payments (id, user_id, amount, currency, plan, status, provider_id, description, created_at, completed_at)
              VALUES ('p1', 'u5', 3, 'usd', 'lite', 'completed', 'in_1', 'Manual charge', ?, ?)`).run(now, now);
  const first = coverage.backfill(db);
  ok('backfill fills a missing row', first.filled === 1, JSON.stringify(first));
  const second = coverage.backfill(db);
  ok('backfill is idempotent', second.filled === 0, JSON.stringify(second));
  ok('backfilled coverage is in the future', coverage.forUser('u5', db).paidThrough > now);
}

// ── 6. status boundaries ─────────────────────────────────────────────────
console.log('— status boundaries —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u6', 'f@x.test', 'lite')").run();
  coverage.record(db, { userId: 'u6', paidAt: now, paidThrough: now + 2 * DAY, amountCents: 300 });
  ok('inside three days reads due-soon', coverage.forUser('u6', db).status === 'due-soon', coverage.forUser('u6', db).status);
  const g = coverage.guard(db, 'u6');
  ok('due-soon still blocks a charge', g.blocked === true);
  ok('the guard names the paid-through date', /paid through/.test(g.reason), g.reason);
  coverage.record(db, { userId: 'u6', paidAt: now, paidThrough: now - DAY, amountCents: 300 });
  ok('a past paid-through cannot shorten a live one', coverage.forUser('u6', db).paidThrough === now + 2 * DAY);
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u6b', 'f2@x.test', 'lite')").run();
  coverage.record(db, { userId: 'u6b', paidAt: now - 40 * DAY, paidThrough: now - 10 * DAY, amountCents: 300, source: 'derived' });
  ok('a historical backfill reads overdue, not paid', coverage.forUser('u6b', db).status === 'overdue', coverage.forUser('u6b', db).status);
}

// ── 7. the panel payload ──────────────────────────────────────────────────
console.log('— summary() —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan) VALUES ('u7', 'g@x.test', 'lite')").run();
  coverage.record(db, { userId: 'u7', paidAt: now, paidThrough: now + 10 * DAY, amountCents: 345, currency: 'usd' });
  const s = coverage.summary(db);
  ok('summary counts the paid account', s.counts.paid === 1, JSON.stringify(s.counts));
  ok('summary serves this box clock', typeof s.serverNow === 'number');
  const acct = s.accounts.find(a => a.userId === 'u7');
  ok('account carries an ISO paid-through', /^\d{4}-\d{2}-\d{2}T/.test(acct.paidThroughIso || ''));
  ok('account carries the amount and source', acct.lastAmountCents === 345 && acct.source === 'stripe');
}

// ── 8. accessGuard honours the counter over a stale mirror ────────────────
console.log('— accessGuard.paidState —');
{
  const db = freshDb();
  db.prepare("INSERT INTO users (id, email, plan, role, status, api_key) VALUES ('u8', 'h@x.test', 'lite', 'user', 'active', 'k8')").run();
  db.prepare(`INSERT INTO subscriptions (id, user_id, plan, billing_cycle, status, current_period_start, current_period_end, provider_sub_id)
              VALUES ('s8', 'u8', 'lite', 'monthly', 'past_due', ?, ?, 'sub_8')`).run(now - 30 * DAY, now + 30 * DAY);
  coverage.record(db, { userId: 'u8', paidAt: now, paidThrough: now + 30 * DAY, amountCents: 345 });

  // Point accessGuard's ./db at this in-memory database without touching the real one.
  const Module = require('node:module');
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === './db') return { getDb: () => db };
    return orig.apply(this, arguments);
  };
  let ag;
  try { ag = require(path.join(ROOT, 'server/src/accessGuard.js')); } finally { Module._load = orig; }
  const st = ag.paidState('u8');
  ok('a stale past_due mirror does not hide a collected payment', st.paid === true, JSON.stringify(st));
  ok('the reason names the paid-through date', /paid through/.test(st.reason), st.reason);
  ok('the source names coverage', st.source === 'coverage', st.source);
  ok('paidUntil matches the counter', st.paidUntil === now + 30 * DAY, String(st.paidUntil));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
