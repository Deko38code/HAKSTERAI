'use strict';
/**
 * Customer & revenue report — the honest counts the admin dashboard shows.
 *
 * 2026-12-27 (owner): the admin panels were reporting plan counts that included
 * the owner's own addresses and system rows, so "enterprise: 6/8" was read as
 * real customers when it never was. This module answers the two questions that
 * matter, from data rather than labels:
 *
 *   Who is a customer?  — every account classified real/house/system by
 *                         houseAccounts.classify(), with a paid flag taken from
 *                         `payments` and `subscriptions`.
 *   How much money?     — the local ledger (`payments`, Stripe-webhook-written)
 *                         and, optionally, a read-only cross-check against the
 *                         live Stripe API (`charges.list`).
 *
 * Rules:
 *  - read-only. Nothing here writes to any table.
 *  - the Stripe cross-check is cached for 5 minutes per process, so a page
 *    refresh does not hit the network, and any Stripe failure degrades to the
 *    ledger figures with an explicit `error` instead of blanking the panel.
 *  - no secret, key, email list or signed URL is ever returned beyond what the
 *    owner dashboard already shows (account email, amount, timestamp).
 */

const houseAccounts = require('./houseAccounts');

const VERIFY_TTL_MS = 5 * 60 * 1000;
const VERIFY_MAX_PAGES = 6;

let _verifyCache = { at: 0, data: null };

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function centsOf(amount) {
  const n = Number(amount || 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** Completed, non-duplicate rows in the local payments ledger. */
function readLedger(db) {
  const out = {
    collectedCents: 0,
    payments: 0,
    refundedCents: 0,
    duplicatesExcluded: 0,
    lastPaymentAt: null,
    currency: 'USD',
    byProvider: {},
    byUser: new Map(),
    rows: [], // completed rows, used to match Stripe charges
  };
  if (!db) return out;

  let rows = [];
  try {
    rows = db.prepare(`SELECT id, user_id, amount, currency, plan, status, payment_method,
        provider_id, duplicate_of, created_at, completed_at
      FROM payments`).all();
  } catch (_) {
    return out; // older DB without the billing table
  }

  for (const r of rows) {
    if (r.duplicate_of) { out.duplicatesExcluded += 1; continue; }
    const status = String(r.status || '').toLowerCase();
    if (status === 'refunded') { out.refundedCents += centsOf(r.amount); continue; }
    if (status !== 'completed') continue;

    const cents = centsOf(r.amount);
    const at = Number(r.completed_at || r.created_at || 0) || null;
    out.collectedCents += cents;
    out.payments += 1;
    if (at && (!out.lastPaymentAt || at > out.lastPaymentAt)) out.lastPaymentAt = at;
    if (r.currency) out.currency = String(r.currency).toUpperCase();

    const provider = String(r.payment_method || 'other').toLowerCase();
    const p = out.byProvider[provider] || { payments: 0, cents: 0 };
    p.payments += 1;
    p.cents += cents;
    out.byProvider[provider] = p;

    out.rows.push({ id: r.id, cents, at, provider, providerId: r.provider_id || null });

    const uid = String(r.user_id || '');
    if (uid) {
      const u = out.byUser.get(uid) || { cents: 0, payments: 0, lastAt: null, providers: {} };
      u.cents += cents;
      u.payments += 1;
      if (at && (!u.lastAt || at > u.lastAt)) u.lastAt = at;
      u.providers[provider] = (u.providers[provider] || 0) + cents;
      out.byUser.set(uid, u);
    }
  }
  return out;
}

/** Accounts with an active/trialing subscription. */
function activeSubscriberIds(db) {
  const set = new Set();
  if (!db) return set;
  try {
    for (const r of db.prepare("SELECT DISTINCT user_id FROM subscriptions WHERE status IN ('active', 'trialing')").all()) {
      if (r.user_id) set.add(String(r.user_id));
    }
  } catch (_) { /* table absent */ }
  return set;
}

/** Every charge on the Stripe account, up to VERIFY_MAX_PAGES pages. */
async function listAllCharges(stripe) {
  const charges = [];
  let startingAfter = null;
  for (let page = 0; page < VERIFY_MAX_PAGES; page++) {
    const params = { limit: 100 };
    if (startingAfter) params.starting_after = startingAfter;
    const res = await stripe.charges.list(params);
    const data = Array.isArray(res && res.data) ? res.data : [];
    charges.push(...data);
    if (!res || !res.has_more || !data.length) break;
    startingAfter = data[data.length - 1].id;
  }
  return charges;
}

/**
 * Read-only Stripe cross-check. Returns settled money split by livemode so a
 * test-mode charge can never be reported as revenue.
 */
async function verifyWithStripe(stripe, { force = false } = {}) {
  if (!stripe) {
    return { ok: false, error: 'Stripe is not configured on this server', checkedAt: nowSec() };
  }
  if (!force && _verifyCache.data && (Date.now() - _verifyCache.at) < VERIFY_TTL_MS) {
    return { ..._verifyCache.data, cached: true };
  }

  let charges;
  try {
    charges = await listAllCharges(stripe);
  } catch (err) {
    const data = { ok: false, error: err.message || 'Stripe charges.list failed', checkedAt: nowSec() };
    _verifyCache = { at: Date.now(), data };
    return data;
  }

  const data = {
    ok: true,
    source: 'stripe.charges.list',
    settledCount: 0,
    settledCents: 0,      // succeeded, net of refunds (test + live)
    liveCents: 0,
    testCents: 0,
    refundedCents: 0,
    liveCharges: 0,
    testCharges: 0,
    lastChargeAt: null,
    livemode: null,       // true when every settled charge is live; false when none are
    checkedAt: nowSec(),
    // The individual settled charges, capped, so the owner can see money that
    // Stripe collected but the local payments table never recorded.
    charges: [],
    chargesTruncated: false,
  };

  for (const ch of charges) {
    const live = Boolean(ch.livemode);
    data.livemode = data.livemode === null ? live : (data.livemode && live);
    if (Number(ch.amount_refunded || 0) > 0) data.refundedCents += Number(ch.amount_refunded || 0);
    const succeeded = ch.status === 'succeeded' || ch.paid === true;
    if (!succeeded) continue;
    const net = Math.max(0, Number(ch.amount || 0) - Number(ch.amount_refunded || 0));
    data.settledCount += 1;
    data.settledCents += net;
    if (live) { data.liveCents += net; data.liveCharges += 1; }
    else { data.testCents += net; data.testCharges += 1; }
    const at = Number(ch.created || 0) || null;
    if (at && (!data.lastChargeAt || at > data.lastChargeAt)) data.lastChargeAt = at;
    if (data.charges.length < 100) {
      data.charges.push({
        id: ch.id,
        amountCents: Number(ch.amount || 0),
        netCents: net,
        currency: String(ch.currency || 'usd').toUpperCase(),
        at,
        live,
        description: ch.description || null,
        customerId: typeof ch.customer === 'string' ? ch.customer : (ch.customer && ch.customer.id) || null,
      });
    } else {
      data.chargesTruncated = true;
    }
  }

  _verifyCache = { at: Date.now(), data };
  return data;
}

/**
 * Build the whole report.
 *
 *   report(db, { stripe, verify = true, force = false })
 */
async function report(db, { stripe = null, verify = true, force = false } = {}) {
  const ledger = readLedger(db);
  const subscribers = activeSubscriberIds(db);

  let accounts = [];
  const counts = { total: 0, real: 0, house: 0, system: 0, unknown: 0, paying: 0, free: 0, subscribers: 0 };
  if (db) {
    try {
      const rows = db.prepare(`SELECT id, username, email, role, plan, status, created_at, last_login_at
        FROM users ORDER BY created_at DESC`).all();
      for (const r of rows) {
        const kind = houseAccounts.classify(r);
        const paidInfo = ledger.byUser.get(String(r.id)) || null;
        const subscribing = subscribers.has(String(r.id));
        const paid = Boolean(paidInfo && paidInfo.cents > 0) || subscribing;
        counts.total += 1;
        counts[kind] = (counts[kind] || 0) + 1;
        if (subscribing) counts.subscribers += 1;
        // A paying account is a customer whatever its address says.
        if (paid) counts.paying += 1;
        else if (kind === 'real') counts.free += 1;
        accounts.push({
          id: r.id,
          username: r.username || null,
          email: r.email || null,
          role: r.role || null,
          plan: r.plan || null,
          status: r.status || null,
          kind,
          paid,
          subscribing,
          paidCents: paidInfo ? paidInfo.cents : 0,
          payments: paidInfo ? paidInfo.payments : 0,
          lastPaidAt: paidInfo ? paidInfo.lastAt : null,
          createdAt: r.created_at || null,
          lastLoginAt: r.last_login_at || null,
        });
      }
    } catch (err) {
      return {
        ok: false,
        error: err.message,
        generatedAt: nowSec(),
        counts,
        accounts,
        revenue: { ledger: { collectedCents: ledger.collectedCents, payments: ledger.payments }, stripe: { ok: false, error: 'users table unreadable' } },
      };
    }
  }

  const stripeCheck = verify ? await verifyWithStripe(stripe, { force }) : { ok: false, error: 'verification skipped' };
  const ledgerStripeCents = (ledger.byProvider.stripe || {}).cents || 0;

  // Match every live charge against a ledger row by amount (±1 cent) inside a
  // ±3 day window. A charge with no match is money Stripe collected that this
  // box never recorded — surfaced explicitly instead of being averaged away.
  const unrecorded = [];
  if (stripeCheck.ok && Array.isArray(stripeCheck.charges)) {
    const used = new Set();
    for (const ch of stripeCheck.charges) {
      if (!ch.live) continue;
      const match = ledger.rows.find((r) =>
        !used.has(r.id) &&
        r.provider === 'stripe' &&
        Math.abs(Number(r.cents || 0) - Number(ch.amountCents || 0)) <= 1 &&
        (!r.at || !ch.at || Math.abs(Number(r.at) - Number(ch.at)) <= 3 * 86400)
      );
      if (match) used.add(match.id);
      else unrecorded.push(ch);
    }
  }
  const unrecordedCents = unrecorded.reduce((n, c) => n + Number(c.netCents || c.amountCents || 0), 0);
  // Verified means: live Stripe agrees the ledger is not inflated. Stripe
  // holding MORE than the ledger is not a failure of the ledger — it is
  // reported as unrecordedCents below.
  const verified = Boolean(stripeCheck.ok && stripeCheck.livemode === true && stripeCheck.liveCents >= ledgerStripeCents);

  return {
    ok: true,
    generatedAt: nowSec(),
    counts,
    revenue: {
      currency: ledger.currency || 'USD',
      ledger: {
        collectedCents: ledger.collectedCents,
        payments: ledger.payments,
        refundedCents: ledger.refundedCents,
        duplicatesExcluded: ledger.duplicatesExcluded,
        lastPaymentAt: ledger.lastPaymentAt,
        byProvider: ledger.byProvider,
      },
      stripe: stripeCheck,
      // Ledger Stripe rows vs live Stripe. verified = Stripe holds at least the
      // ledger amount; unrecordedCents = the excess Stripe holds that this box
      // has no payments row for.
      ledgerStripeCents,
      unrecordedCents,
      unrecorded: unrecorded.slice(0, 20),
      verified,
      verifiedCents: verified ? stripeCheck.liveCents : null,
    },
    accounts,
  };
}

module.exports = {
  report,
  readLedger,
  verifyWithStripe,
  _clearVerifyCache: () => { _verifyCache = { at: 0, data: null }; },
};
