'use strict';
/**
 * Payment coverage — the "paid through" counter. 2026-12-21.
 *
 * Why this exists (owner, 2026-12-21: "i just charged 3.45 it worked for miss pay
 * but we need counter to know if user paid to stop charging til following payment
 * is due again turns that specfic user pay off til set time").
 *
 * The two facts the box could not state before this file:
 *
 *   1. WHO IS PAID, AND UNTIL WHEN. `subscriptions` says *that* a card should be
 *      billed; `payments` says *that* money moved. Neither answers "is this
 *      account paid off right now, and on what date does the next charge
 *      become due?" — so a customer who just paid $3.45 stayed `past_due` on
 *      screen (and in `accessGuard.paidState`) while the money was already in
 *      Stripe. That is what this table is for.
 *
 *   2. DO NOT CHARGE AGAIN BEFORE THAT DATE. Once coverage exists through a
 *      future date, creating another charge for that account is refused unless
 *      the owner explicitly forces it.
 *
 * The rules that keep it honest:
 *   • Coverage is only ever written from a payment that actually completed
 *     (Stripe webhook, checkout, owner recharge/manual charge, BTC/crypto).
 *     Nothing here invents entitlement from a plan string.
 *   • `paid_through` only ever moves FORWARD (MAX on upsert). A redelivered or
 *     out-of-order event can never shorten a period a customer paid for.
 *   • `paid_through` is the date the NEXT charge becomes due — the end of the
 *     period the payment bought. That is exactly the owner's "paid off til set
 *     time".
 *   • Reads never write. `backfill()` is the only writer that runs on a read,
 *     and it is idempotent and derived from the ledger the box already has.
 */

const { getDb } = require('./db');

// How long one billing cycle buys when Stripe has no period to hand us.
const CYCLE_SECONDS = {
  monthly: 30 * 86400,
  yearly: 365 * 86400,
  weekly: 7 * 86400,
  daily: 86400,
  quarterly: 91 * 86400,
};

// A period this far out is a data error, not a term (lifetime plans are
// recorded as a cancelled subscription, not a 100-year period).
const MAX_HORIZON = 5 * 365 * 86400;

function now() { return Math.floor(Date.now() / 1000); }

function iso(sec) { return sec ? new Date(Number(sec) * 1000).toISOString() : null; }

function ensureSchema(db) {
  const d = db || getDb();
  d.exec(`
    CREATE TABLE IF NOT EXISTS payment_coverage (
      user_id          TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      paid_through     INTEGER NOT NULL DEFAULT 0,  -- unix secs: next charge becomes due here
      covered_from     INTEGER,                     -- start of the period this payment bought
      last_payment_at  INTEGER,
      last_amount_cents INTEGER NOT NULL DEFAULT 0,
      last_currency    TEXT,
      last_payment_id  TEXT,                        -- payments.id / provider receipt
      last_invoice_id  TEXT,                        -- Stripe invoice or provider invoice
      source           TEXT,                        -- stripe-renewal | stripe-checkout | owner-recharge | owner-manual | crypto | derived
      note             TEXT,
      updated_at       INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_coverage_through ON payment_coverage(paid_through DESC);
  `);
  return d;
}

/**
 * Record a completed payment's coverage. `paidThrough` is the date the next
 * charge becomes due. Returns the resulting row.
 *
 * Deliberately additive: an older/lesser period can never roll coverage back.
 */
function record(db, {
  userId, paidThrough, coveredFrom = null, paidAt = null,
  amountCents = 0, currency = 'usd', paymentId = null, invoiceId = null,
  source = 'stripe', note = null,
} = {}) {
  if (!userId) throw new Error('coverage.record: userId is required');
  const d = ensureSchema(db);
  const at = Number(paidAt) || now();
  let through = Number(paidThrough) || 0;
  // No period at all: one cycle from the payment. An explicit period is kept as
  // given — a historical backfill writes the past date it really bought, which
  // reads as `overdue`, not as fresh coverage. Coverage never moves backwards
  // (the upsert takes MAX), so a past value can never take anything away.
  if (!through) through = at + CYCLE_SECONDS.monthly;
  if (through - at > MAX_HORIZON) through = at + CYCLE_SECONDS.monthly;

  d.prepare(`
    INSERT INTO payment_coverage
      (user_id, paid_through, covered_from, last_payment_at, last_amount_cents,
       last_currency, last_payment_id, last_invoice_id, source, note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
    ON CONFLICT(user_id) DO UPDATE SET
      -- MAX(), not excluded: coverage only ever extends.
      paid_through      = MAX(payment_coverage.paid_through, excluded.paid_through),
      covered_from      = CASE WHEN excluded.paid_through >= payment_coverage.paid_through
                               THEN excluded.covered_from ELSE payment_coverage.covered_from END,
      last_payment_at   = excluded.last_payment_at,
      last_amount_cents = excluded.last_amount_cents,
      last_currency     = excluded.last_currency,
      last_payment_id   = COALESCE(excluded.last_payment_id, payment_coverage.last_payment_id),
      last_invoice_id   = COALESCE(excluded.last_invoice_id, payment_coverage.last_invoice_id),
      source            = excluded.source,
      note              = excluded.note,
      updated_at        = unixepoch()
  `).run(
    String(userId), Math.round(through), coveredFrom ? Math.round(Number(coveredFrom)) : null,
    at, Math.round(Number(amountCents) || 0), String(currency || 'usd').toLowerCase(),
    paymentId ? String(paymentId) : null, invoiceId ? String(invoiceId) : null,
    String(source || 'stripe'), note ? String(note).slice(0, 400) : null,
  );
  return d.prepare('SELECT * FROM payment_coverage WHERE user_id = ?').get(String(userId));
}

/** The period a completed payment bought, derived from what the box already knows. */
function derivePeriodForPayment(db, payment, sub) {
  const paidAt = Number(payment.completed_at || payment.created_at || 0) || now();
  let paidThrough = 0;
  let coveredFrom = null;
  // A subscription period is authoritative for the *billing* window, but only
  // when this payment actually falls inside it. The $3.45 paid on Dec 21 sits
  // inside the Dec 20 → Jan 20 period, so coverage runs to Jan 20. The Nov 20
  // checkout does not sit inside that period, so it keeps its own month.
  if (sub && Number(sub.current_period_end) > paidAt && Number(sub.current_period_start) <= paidAt + 86400) {
    paidThrough = Number(sub.current_period_end);
    coveredFrom = Number(sub.current_period_start) || null;
  }
  if (!paidThrough) {
    const cycle = String((sub && sub.billing_cycle) || payment.billing_cycle || 'monthly');
    paidThrough = paidAt + (CYCLE_SECONDS[cycle] || CYCLE_SECONDS.monthly);
    coveredFrom = paidAt;
  }
  return { paidAt, paidThrough, coveredFrom };
}

// Only money that arrived through a real rail may be turned into coverage.
// `POST /api/receipts` lets an authenticated caller write a `payments` row of
// its own, so a row in that table is NOT by itself proof of payment. A
// verifiable payment carries a provider id from one of the rails below, and
// either a description this server writes or a provider marker in metadata.
// Anything else is shown in the ledger but never becomes entitlement.
const RAIL_SQL = `(
     lower(COALESCE(provider_id,'')) LIKE 'cs_%'
  OR lower(COALESCE(provider_id,'')) LIKE 'in_%'
  OR lower(COALESCE(provider_id,'')) LIKE 'ch_%'
  OR lower(COALESCE(provider_id,'')) LIKE 'pi_%'
  OR lower(COALESCE(provider_id,'')) LIKE 're_%'
  OR lower(COALESCE(provider_id,'')) LIKE 'sub_%'
  OR lower(COALESCE(provider_id,'')) LIKE 'btc%'
  OR lower(COALESCE(provider_id,'')) LIKE 'crypto%'
  OR lower(COALESCE(provider_id,'')) LIKE 'tx_%'
)`;

const SERVER_DESCRIPTIONS = new Set([
  'Stripe checkout', 'Stripe renewal', 'Stripe payment', 'Manual charge',
]);

function isVerifiablePayment(payment) {
  if (!payment || !payment.provider_id) return false;
  // A one-time purchase (credit pack, marketplace build) moves real money but
  // buys no term — it grants credits or a deliverable, not coverage.
  if (String(payment.billing_cycle || '') === 'one_time') return false;
  if (!/^(cs_|in_|ch_|pi_|re_|sub_|btc|crypto|tx_)/i.test(String(payment.provider_id))) return false;
  if (SERVER_DESCRIPTIONS.has(String(payment.description || ''))) return true;
  try {
    const meta = payment.metadata ? (typeof payment.metadata === 'string' ? JSON.parse(payment.metadata) : payment.metadata) : null;
    if (meta && ['marketplace_item', 'credit_pack'].includes(String(meta.kind || ''))) return false;
    if (meta && (meta.provider || meta.stripe_invoice_id || meta.stripe_subscription_id || meta.stripe_session_id || meta.btc_invoice)) return true;
  } catch { /* unparseable metadata is not proof */ }
  return false;
}

/**
 * Derive coverage for one account from the ledger it already has — used for
 * payments recorded before this table existed, and as the fallback when no row
 * has been written yet.
 */
function derive(db, userId) {
  const d = ensureSchema(db);
  let payment = null;
  let sub = null;
  try {
    payment = d.prepare(`
      SELECT id, amount, currency, plan, billing_cycle, provider_id, description, metadata,
             created_at, completed_at
        FROM payments
       WHERE user_id = ? AND status = 'completed' AND COALESCE(duplicate_of, '') = ''
         AND COALESCE(billing_cycle, '') <> 'one_time'
         AND ${RAIL_SQL}
       ORDER BY COALESCE(completed_at, created_at) DESC, rowid DESC
       LIMIT 1`).get(String(userId)) || null;
  } catch { payment = null; }
  if (!payment || !isVerifiablePayment(payment)) return null;
  try {
    sub = d.prepare(`
      SELECT plan, billing_cycle, status, current_period_start, current_period_end
        FROM subscriptions WHERE user_id = ?
       ORDER BY COALESCE(current_period_end, 0) DESC LIMIT 1`).get(String(userId)) || null;
  } catch { sub = null; }
  const period = derivePeriodForPayment(d, payment, sub);
  return {
    userId: String(userId),
    ...period,
    amountCents: Math.round(Number(payment.amount || 0) * 100),
    currency: String(payment.currency || 'usd').toLowerCase(),
    paymentId: payment.provider_id || payment.id,
    invoiceId: payment.provider_id || null,
    source: 'derived',
    note: payment.description || null,
    plan: payment.plan || (sub && sub.plan) || null,
  };
}

/**
 * Write coverage for every account that has a completed payment but no row (or
 * a row older than its latest payment). Idempotent; safe to call on any read.
 */
function backfill(db) {
  const d = ensureSchema(db);
  let users = [];
  try {
    users = d.prepare(`
      SELECT p.user_id, MAX(COALESCE(p.completed_at, p.created_at)) AS last_at
        FROM payments p
       WHERE p.status = 'completed' AND COALESCE(p.duplicate_of, '') = ''
         AND p.user_id IS NOT NULL
         AND COALESCE(p.billing_cycle, '') <> 'one_time'
         AND ${RAIL_SQL.replace(/\bprovider_id\b/g, 'p.provider_id')}
       GROUP BY p.user_id`).all();
  } catch { return { filled: 0 }; }
  let filled = 0;
  const existing = d.prepare('SELECT last_payment_at, paid_through FROM payment_coverage WHERE user_id = ?');
  for (const u of users) {
    const row = existing.get(u.user_id);
    if (row && Number(row.last_payment_at || 0) >= Number(u.last_at || 0)) continue;
    const derived = derive(db, u.user_id);
    if (!derived) continue;
    record(db, {
      userId: u.user_id,
      paidThrough: derived.paidThrough,
      coveredFrom: derived.coveredFrom,
      paidAt: derived.paidAt,
      amountCents: derived.amountCents,
      currency: derived.currency,
      paymentId: derived.paymentId,
      invoiceId: derived.invoiceId,
      source: 'derived',
      note: derived.note ? `derived from recorded payment · ${derived.note}` : 'derived from recorded payment',
    });
    filled += 1;
  }
  return { filled };
}

/**
 * The coverage a paid invoice buys.
 *
 * `paid_through` is the date the NEXT charge becomes due. For a subscription
 * invoice that is the subscription's current period end when it is later than
 * the invoice's own period — that is the date Stripe will bill again, which is
 * exactly what the owner means by "paid off til set time". A standalone invoice
 * (an owner manual charge) has only its own period, so that is used; with no
 * period at all, one billing cycle from the payment.
 */
function periodForInvoice(invoice, sub, { paidAt = null } = {}) {
  const line = invoice && invoice.lines && invoice.lines.data && invoice.lines.data[0];
  const linePeriod = line && line.period;
  const start = Number(
    (invoice && invoice.period_start) || (linePeriod && linePeriod.start) || 0,
  ) || null;
  let end = Number(
    (invoice && invoice.period_end) || (linePeriod && linePeriod.end) || 0,
  ) || 0;
  const subEnd = Number(sub && sub.current_period_end) || 0;
  if (subEnd > end) end = subEnd;
  if (!end) {
    const at = Number(paidAt) || now();
    const cycle = String((sub && sub.billing_cycle) || 'monthly');
    end = at + (CYCLE_SECONDS[cycle] || CYCLE_SECONDS.monthly);
    return { paidThrough: end, coveredFrom: at };
  }
  return { paidThrough: end, coveredFrom: start };
}

const STATUS_WINDOW = 3 * 86400; // "due soon" inside three days

/**
 * The counter for one account. Never writes except to ensure the schema.
 * @returns {{userId, email, plan, paidThrough, paidThroughIso, secondsLeft,
 *            daysLeft, status, nextDueIso, lastPaymentAt, lastAmountCents,
 *            lastCurrency, lastInvoiceId, source, subscription}}
 */
function forUser(userId, db) {
  const d = ensureSchema(db);
  const id = String(userId || '');
  const t = now();
  let user = null, sub = null, row = null;
  try { user = d.prepare('SELECT id, email, username, plan FROM users WHERE id = ?').get(id) || null; } catch {}
  try {
    sub = d.prepare(`SELECT plan, billing_cycle, status, current_period_start, current_period_end, cancel_at_period_end, provider_sub_id
      FROM subscriptions WHERE user_id = ? ORDER BY COALESCE(current_period_end, 0) DESC LIMIT 1`).get(id) || null;
  } catch {}
  try { row = d.prepare('SELECT * FROM payment_coverage WHERE user_id = ?').get(id) || null; } catch {}

  let paidThrough = Number(row && row.paid_through) || 0;
  let coveredFrom = Number(row && row.covered_from) || null;
  let source = row ? (row.source || 'derived') : null;
  let lastPaymentAt = Number(row && row.last_payment_at) || null;
  let lastAmountCents = Number(row && row.last_amount_cents) || 0;
  let lastCurrency = (row && row.last_currency) || null;
  let lastInvoiceId = (row && row.last_invoice_id) || null;

  if (!paidThrough) {
    const derived = derive(d, id);
    if (derived) {
      paidThrough = derived.paidThrough;
      coveredFrom = derived.coveredFrom;
      source = 'derived';
      lastPaymentAt = derived.paidAt;
      lastAmountCents = derived.amountCents;
      lastCurrency = derived.currency;
      lastInvoiceId = derived.invoiceId;
    }
  }

  const secondsLeft = paidThrough ? paidThrough - t : 0;
  const status = !paidThrough ? 'no-coverage'
    : secondsLeft <= 0 ? 'overdue'
    : secondsLeft <= STATUS_WINDOW ? 'due-soon'
    : 'paid';

  return {
    userId: id,
    email: (user && user.email) || null,
    username: (user && user.username) || null,
    plan: (user && user.plan) || (sub && sub.plan) || null,
    subscriptionPlan: (sub && sub.plan) || null,
    subscriptionStatus: (sub && sub.status) || null,
    cancelAtPeriodEnd: Boolean(sub && sub.cancel_at_period_end),
    paidThrough,
    paidThroughIso: iso(paidThrough),
    coveredFrom,
    coveredFromIso: iso(coveredFrom),
    secondsLeft: paidThrough ? secondsLeft : null,
    daysLeft: paidThrough ? Math.floor(secondsLeft / 86400) : null,
    status,
    nextDueIso: iso(paidThrough),
    lastPaymentAt,
    lastPaymentAtIso: iso(lastPaymentAt),
    lastAmountCents,
    lastCurrency: lastCurrency ? String(lastCurrency).toUpperCase() : null,
    lastInvoiceId,
    source,
    serverNow: t,
  };
}

/** Every account the box knows is covered, paid, due or overdue. */
function list(db, { limit = 200 } = {}) {
  const d = ensureSchema(db);
  backfill(d);
  let rows = [];
  try {
    rows = d.prepare(`
      SELECT u.id, u.email, u.username, u.plan
        FROM users u
       WHERE EXISTS (SELECT 1 FROM payment_coverage c WHERE c.user_id = u.id)
          OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id)
       ORDER BY u.created_at DESC
       LIMIT ?`).all(Math.min(1000, Math.max(1, Number(limit) || 200)));
  } catch { rows = []; }
  return rows.map(r => forUser(r.id, d));
}

/** Summary counts for the top of the panel. */
function summary(db) {
  const all = list(db);
  const t = now();
  return {
    serverNow: t,
    counts: {
      total: all.length,
      paid: all.filter(a => a.status === 'paid').length,
      dueSoon: all.filter(a => a.status === 'due-soon').length,
      overdue: all.filter(a => a.status === 'overdue').length,
      noCoverage: all.filter(a => a.status === 'no-coverage').length,
    },
    accounts: all,
  };
}

/**
 * "Should this account be charged right now?" — the guard the charge paths call.
 * A future paid_through means no: the customer has already paid through it.
 */
function guard(db, userId, { force = false } = {}) {
  const cov = forUser(userId, db);
  const blocked = !force && cov.paidThrough > cov.serverNow;
  return {
    blocked,
    forced: Boolean(force && cov.paidThrough > cov.serverNow),
    paidThrough: cov.paidThrough,
    paidThroughIso: cov.paidThroughIso,
    status: cov.status,
    secondsLeft: cov.secondsLeft,
    reason: blocked
      ? `already paid through ${cov.paidThroughIso} (${Math.max(0, Math.ceil(cov.secondsLeft / 3600))}h left) — no charge is due yet`
      : (cov.paidThrough ? 'coverage has ended — the next charge is due' : 'no coverage on record'),
    coverage: cov,
  };
}

module.exports = {
  CYCLE_SECONDS,
  ensureSchema,
  record,
  derive,
  isVerifiablePayment,
  derivePeriodForPayment,
  periodForInvoice,
  backfill,
  forUser,
  list,
  summary,
  guard,
  iso,
  now,
};
