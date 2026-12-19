'use strict';
/**
 * Recurring-billing reconciliation — 2026-12-19.
 *
 * Why this exists (owner, 2026-12-19: "make sure haksterai.com payments are
 * charging cards monthy ... it works when sighning up but fails to charge user
 * again at the correct time we need to build that part into our admin sys").
 *
 * Stripe charges a subscription on its own schedule — the webhook handlers in
 * index.js only *record* what Stripe did. So the local `subscriptions` row is
 * a mirror, and a mirror that is only ever written by a webhook goes stale the
 * moment a webhook is missed: the live row here was left with NULL
 * current_period_start/end even though Stripe holds real item-level dates, so
 * nothing in the admin could answer "when is the next charge?".
 *
 * This module reads the truth from Stripe and writes it back. It is
 * deliberately standalone: it can be executed with plain `node`, which means a
 * backfill lands immediately without restarting the API server (§37 / §45 — a
 * restart drops any attached CLI session).
 *
 * Nothing here changes a model, route, provider order, rate, plan or allowance
 * (§19.3, §22.4, §26), and it never prints a key, a customer secret or a
 * webhook signing secret (§9, §23, §31).
 *
 * CLI:
 *   node server/src/billingReconcile.js            # dry run, prints drift only
 *   node server/src/billingReconcile.js --apply    # writes the mirror
 *   node server/src/billingReconcile.js --json     # machine-readable result
 */

const path = require('path');

// Stripe status → the statuses the `subscriptions` CHECK constraint allows.
// Same mapping the webhook handler uses, kept here so the two can never drift
// apart on a value that would fail the constraint.
const STATUS_MAP = {
  active: 'active',
  trialing: 'trialing',
  past_due: 'past_due',
  canceled: 'cancelled',
  unpaid: 'past_due',
  incomplete: 'past_due',
  incomplete_expired: 'expired',
  paused: 'past_due',
};

function mapStatus(stripeStatus) {
  return STATUS_MAP[stripeStatus] || 'past_due';
}

// Stripe's newer API moved the billing period onto subscription items, and an
// invoice's subscription under parent.subscription_details. Read both
// locations — identical to index.js so a reconciled row matches an applied one.
function stripePeriod(sub) {
  if (!sub) return { start: null, end: null };
  const item = sub.items && sub.items.data && sub.items.data[0];
  return {
    start: sub.current_period_start ?? (item && item.current_period_start) ?? null,
    end: sub.current_period_end ?? (item && item.current_period_end) ?? null,
  };
}

function isoFromUnix(sec) {
  return sec ? new Date(sec * 1000).toISOString() : null;
}

/** Every subscription on the account, paged, with its customer and price. */
async function collectStripeSubscriptions(stripe, { maxPages = 5 } = {}) {
  const out = [];
  let startingAfter = null;
  for (let page = 0; page < maxPages; page++) {
    const params = { limit: 100, status: 'all', expand: ['data.customer', 'data.items.data.price'] };
    if (startingAfter) params.starting_after = startingAfter;
    const res = await stripe.subscriptions.list(params);
    out.push(...res.data);
    if (!res.has_more || !res.data.length) break;
    startingAfter = res.data[res.data.length - 1].id;
  }
  return out;
}

/** The customer's human identifier, without ever touching payment material. */
function customerLabel(customer) {
  if (!customer) return null;
  if (typeof customer === 'string') return customer;
  return customer.email || customer.name || customer.id || null;
}

/**
 * Compare every Stripe subscription against the local mirror and report, and
 * optionally write, the differences.
 *
 * @returns {{ok:boolean, dryRun:boolean, checked:number, changes:Array, drift:number}}
 */
async function reconcile({ db, stripe, dryRun = true }) {
  const remote = await collectStripeSubscriptions(stripe);
  const changes = [];

  const findLocal = db.prepare('SELECT * FROM subscriptions WHERE provider_sub_id = ?');
  const update = db.prepare(`UPDATE subscriptions
    SET status = ?, current_period_start = ?, current_period_end = ?,
        cancel_at_period_end = ?, updated_at = unixepoch()
    WHERE provider_sub_id = ?`);

  for (const sub of remote) {
    const row = findLocal.get(sub.id);
    const period = stripePeriod(sub);
    const status = mapStatus(sub.status);
    const cancelAtEnd = sub.cancel_at_period_end ? 1 : 0;

    if (!row) {
      // A subscription Stripe bills that this box has no row for. Do not
      // invent a row: the owner decides. Reported so it is never silent.
      changes.push({
        providerSubId: sub.id,
        customer: customerLabel(sub.customer),
        action: 'no-local-row',
        stripeStatus: sub.status,
        periodStart: isoFromUnix(period.start),
        periodEnd: isoFromUnix(period.end),
      });
      continue;
    }

    const diffs = [];
    if (row.status !== status) diffs.push({ field: 'status', from: row.status, to: status });
    // Never overwrite a real local value with a null from Stripe, and never
    // write a null over a null — that is not drift, that is the same nothing.
    if (period.start && row.current_period_start !== period.start) {
      diffs.push({ field: 'current_period_start', from: isoFromUnix(row.current_period_start), to: isoFromUnix(period.start) });
    }
    if (period.end && row.current_period_end !== period.end) {
      diffs.push({ field: 'current_period_end', from: isoFromUnix(row.current_period_end), to: isoFromUnix(period.end) });
    }
    if (Number(row.cancel_at_period_end || 0) !== cancelAtEnd) {
      diffs.push({ field: 'cancel_at_period_end', from: Number(row.cancel_at_period_end || 0), to: cancelAtEnd });
    }
    if (!diffs.length) continue;

    if (!dryRun) {
      update.run(status, period.start || row.current_period_start || null,
        period.end || row.current_period_end || null, cancelAtEnd, sub.id);
    }
    changes.push({
      providerSubId: sub.id,
      localId: row.id,
      userId: row.user_id,
      plan: row.plan,
      customer: customerLabel(sub.customer),
      stripeStatus: sub.status,
      action: dryRun ? 'would-update' : 'updated',
      diffs,
    });
  }

  return { ok: true, dryRun, checked: remote.length, drift: changes.length, changes };
}

/**
 * Owner-facing snapshot behind GET /api/admin/billing/subscriptions.
 *
 * Answers, for every local subscription: is the card actually going to be
 * charged, when, how much, and what happened last time. Read-only.
 */
async function snapshot({ db, stripe, previewLimit = 20 }) {
  const rows = db.prepare(`
    SELECT s.*, u.email AS user_email, u.plan AS user_plan, u.stripe_customer_id
    FROM subscriptions s
    LEFT JOIN users u ON u.id = s.user_id
    ORDER BY s.created_at DESC
    LIMIT 200
  `).all();

  // Live truth from Stripe, keyed by subscription id.
  const remoteById = new Map();
  let stripeError = null;
  if (stripe) {
    try {
      for (const sub of await collectStripeSubscriptions(stripe)) remoteById.set(sub.id, sub);
    } catch (err) {
      stripeError = err && err.message ? err.message : String(err);
    }
  }

  const subs = [];
  let previews = 0;
  for (const row of rows) {
    const sub = row.provider_sub_id ? remoteById.get(row.provider_sub_id) : null;
    const period = sub ? stripePeriod(sub) : { start: row.current_period_start, end: row.current_period_end };
    const item = sub && sub.items && sub.items.data && sub.items.data[0];
    const price = item && item.price;
    const entry = {
      id: row.id,
      providerSubId: row.provider_sub_id || null,
      userId: row.user_id,
      email: row.user_email || null,
      plan: row.plan,
      accountPlan: row.user_plan || null,
      billingCycle: row.billing_cycle,
      localStatus: row.status,
      // `inSync` is the honest answer to "does this box agree with Stripe?".
      stripeStatus: sub ? sub.status : null,
      inSync: sub ? (mapStatus(sub.status) === row.status) : null,
      cancelAtPeriodEnd: sub ? !!sub.cancel_at_period_end : !!row.cancel_at_period_end,
      periodStart: isoFromUnix(period.start),
      periodEnd: isoFromUnix(period.end),
      amount: price && price.unit_amount != null ? price.unit_amount / 100 : null,
      currency: (price && price.currency) || null,
      interval: (price && price.recurring && price.recurring.interval) || null,
      intervalCount: (price && price.recurring && price.recurring.interval_count) || null,
      nextCharge: null,
    };

    // The decisive reading: what Stripe itself will charge, and when. Only
    // asked of live subscriptions, and bounded so an admin page load can never
    // turn into a rate-limit incident.
    if (stripe && sub && ['active', 'trialing', 'past_due'].includes(sub.status) && previews < previewLimit) {
      previews += 1;
      try {
        const preview = await stripe.invoices.createPreview({ subscription: sub.id });
        entry.nextCharge = {
          amount: (preview.amount_due || 0) / 100,
          currency: preview.currency || (price && price.currency) || 'usd',
          at: isoFromUnix(preview.next_payment_attempt || preview.period_start || null),
          periodStart: isoFromUnix(preview.period_start),
          periodEnd: isoFromUnix(preview.period_end),
        };
      } catch (err) {
        entry.nextCharge = { error: (err && err.message) || 'preview failed' };
      }
    }

    // What actually happened, from this box's own ledger.
    let recent = { renewals: [], failed: 0, lastPaidAt: null };
    try {
      const renewals = db.prepare(`SELECT id, amount, currency, completed_at, metadata FROM payments
        WHERE user_id = ? AND description = 'Stripe renewal' AND COALESCE(duplicate_of, '') = ''
        ORDER BY completed_at DESC LIMIT 5`).all(row.user_id);
      recent.renewals = renewals.map(r => ({
        id: r.id, amount: r.amount, currency: r.currency,
        at: isoFromUnix(r.completed_at),
      }));
      const failed = db.prepare(`SELECT COUNT(*) AS n FROM stripe_webhook_events
        WHERE user_id = ? AND outcome = 'payment-failed'`).get(row.user_id);
      recent.failed = failed ? failed.n : 0;
      const lastPaid = db.prepare(`SELECT MAX(completed_at) AS t FROM payments WHERE user_id = ? AND status = 'completed'`).get(row.user_id);
      recent.lastPaidAt = isoFromUnix(lastPaid && lastPaid.t);
    } catch (_) { /* the ledger read is best-effort; the subscription facts above are not */ }
    entry.recent = recent;

    subs.push(entry);
  }

  // Webhook destinations sharing the account's billing events. Two endpoints
  // on one URL deliver every event twice; this is how the owner sees it.
  let endpoints = [];
  if (stripe) {
    try {
      const list = await stripe.webhookEndpoints.list({ limit: 20 });
      endpoints = list.data.map(e => ({
        id: e.id, url: e.url, status: e.status,
        events: e.enabled_events || [],
        apiVersion: e.api_version || null,
        created: isoFromUnix(e.created),
        description: e.description || null,
      })); // `secret` is never copied — Stripe returns it only at creation anyway
    } catch (_) { /* reported as absent, not guessed */ }
  }

  const active = subs.filter(s => ['active', 'trialing'].includes(s.localStatus));
  const outOfSync = subs.filter(s => s.inSync === false);

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    stripeError,
    counts: {
      total: subs.length,
      active: active.length,
      pastDue: subs.filter(s => s.localStatus === 'past_due').length,
      cancelled: subs.filter(s => ['cancelled', 'expired'].includes(s.localStatus)).length,
      outOfSync: outOfSync.length,
    },
    subscriptions: subs,
    endpoints,
  };
}

module.exports = {
  STATUS_MAP,
  mapStatus,
  stripePeriod,
  collectStripeSubscriptions,
  reconcile,
  snapshot,
};

// ── CLI entry: `node server/src/billingReconcile.js [--apply] [--json]` ──
if (require.main === module) {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const asJson = argv.includes('--json');

  // Load server/.env in-process, without dotenv and without echoing anything.
  const fs = require('fs');
  const envPath = path.join(__dirname, '..', '.env');
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!(m[1] in process.env)) process.env[m[1]] = v;
    }
  } catch (err) {
    console.error('[billing] cannot read server/.env:', err.message);
    process.exit(2);
  }

  const key = process.env.STRIPE_SECRET_KEY || '';
  if (!/^sk_(live|test)_/.test(key)) {
    console.error('[billing] STRIPE_SECRET_KEY is missing or not a secret key');
    process.exit(2);
  }

  const Stripe = require('stripe');
  const stripe = Stripe(key);
  const { getDb } = require('./db');
  const db = getDb();

  reconcile({ db, stripe, dryRun: !apply })
    .then((result) => {
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`[billing] mode=${apply ? 'apply' : 'dry-run'} · stripe subscriptions checked ${result.checked} · drift ${result.drift}`);
      for (const c of result.changes) {
        if (c.action === 'no-local-row') {
          console.log(`  ! ${c.providerSubId} (${c.customer || 'unknown'}) is ${c.stripeStatus} on Stripe but has no local row — not created; owner decides`);
          continue;
        }
        console.log(`  ${c.action} ${c.providerSubId} · plan ${c.plan} · ${c.customer || c.userId}`);
        for (const d of c.diffs) {
          console.log(`      ${d.field}: ${d.from === null ? 'null' : d.from} → ${d.to === null ? 'null' : d.to}`);
        }
      }
      if (!result.drift) console.log('  mirror already matches Stripe — nothing to write');
    })
    .catch((err) => {
      console.error('[billing] reconcile failed:', err && err.message ? err.message : err);
      process.exitCode = 1;
    });
}
