'use strict';
/**
 * Resolved declines — a failure that the same charge later paid for.
 * 2026-12-28 (owner): "need it to know when same user charge has been resolved
 * to clear the sitting failed one that has new one paid and fixed … archive card".
 *
 * The problem this solves: `payments` only holds money that moved, and a decline
 * only ever existed in `stripe_webhook_events`. So when a card was refused and
 * the customer (or the owner through Recharge) then paid, the panel kept showing
 * the old decline forever — next to a receipt for the same money. The failed row
 * never cleared, the "Declined attempts" total stayed wrong, and the owner had no
 * way to tell "still owed" from "already collected".
 *
 * The rules that keep it honest:
 *   • A decline is only resolved by PROOF of a later payment for the SAME money:
 *     same user, and either the same Stripe invoice id on both sides or — when
 *     the failure names no invoice — an exact amount match. Never guessed by
 *     name, email or time alone.
 *   • The payment must also actually have SUCCEEDED (owner, 2026-12-28: "it only
 *     archives if new payment is present and successful"). A completed receipt
 *     or a recharge Stripe accepted counts. A settle (`paid_out_of_band`, no card
 *     charged) and the coverage counter are owner assertions, not payments:
 *     they are surfaced as a confirm-archive hint and never file a row alone.
 *     When the owner settles an invoice, that invoice's declines are filed as
 *     the owner's own archive at that moment — explicit, final, never reversed.
 *   • The success must be at or after the failure and inside MATCH_WINDOW;
 *     a payment from the previous cycle can never clear this cycle's decline.
 *   • Resolution is derived, then persisted as `resolved_at`/`resolved_by` plus
 *     `archived_at`/`archived_by='auto'`, so the failure leaves the live list and
 *     the proof stays readable. If the proving payment is later refunded or
 *     voided, `reconcile()` reverses its own archive — the panel goes back to
 *     showing a real decline rather than a false clean.
 *   • An owner can archive a decline the matcher cannot prove (paid outside the
 *     system); that is `archived_by='owner'` and is never auto-reversed.
 *   • Reads are safe: `reconcile()` is idempotent, writes only these four columns
 *     and only for outcomes that are already failures.
 */

// A decline and its replacement payment must be close in time. Beyond this the
// two are different money even if the amounts happen to match.
const MATCH_WINDOW_SECONDS = 45 * 86400;

const FAILURE_OUTCOMES = ['payment-failed', 'acknowledged-failure'];
const SETTLED_OUTCOMES = ['settled-out-of-band', 'manual-recharge'];

function invoiceIdFromMessage(msg) {
  const m = String(msg || '').match(/\b(in_[A-Za-z0-9]{8,})\b/);
  return m ? m[1] : null;
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch (_) { return false; }
}

function ensureSchema(db) {
  if (!tableExists(db, 'stripe_webhook_events')) return db;
  const cols = new Set(db.prepare('PRAGMA table_info(stripe_webhook_events)').all().map(c => c.name));
  // Additive only — an existing install keeps every row it already has.
  if (!cols.has('resolved_at')) db.exec('ALTER TABLE stripe_webhook_events ADD COLUMN resolved_at INTEGER');
  if (!cols.has('resolved_by')) db.exec('ALTER TABLE stripe_webhook_events ADD COLUMN resolved_by TEXT');
  if (!cols.has('archived_at')) db.exec('ALTER TABLE stripe_webhook_events ADD COLUMN archived_at INTEGER');
  if (!cols.has('archived_by')) db.exec('ALTER TABLE stripe_webhook_events ADD COLUMN archived_by TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_stripe_webhook_events_resolved ON stripe_webhook_events(resolved_at)');
  return db;
}

/**
 * Everything that could prove a decline was paid: real receipts, owner settles,
 * owner recharges and the coverage counter. Read-only.
 */
function collectSuccesses(db) {
  const out = [];
  try {
    if (tableExists(db, 'payments')) {
      // Recent receipts only: a decline older than MATCH_WINDOW cannot be
      // cleared by anything anyway, and this keeps a polled read cheap.
      const rows = db.prepare(`SELECT id, user_id, amount, currency, provider_id, description,
          COALESCE(completed_at, created_at) AS at
        FROM payments
        WHERE status = 'completed' AND COALESCE(duplicate_of, '') = ''
        ORDER BY COALESCE(completed_at, created_at) DESC LIMIT 2000`).all();
      for (const r of rows) {
        out.push({
          id: r.id, kind: 'payment', userId: r.user_id || null,
          at: Number(r.at || 0),
          amountCents: Math.round(Number(r.amount || 0) * 100),
          invoiceId: r.provider_id || null,
          label: r.description || 'payment',
          // Money arrived and the receipt stands: this is the only evidence
          // that may archive a decline without a human deciding.
          proof: true,
        });
      }
    }
  } catch (_) { /* a half-migrated ledger must not break the read */ }

  try {
    ensureSchema(db);
    const marks = SETTLED_OUTCOMES.map(() => '?').join(',');
    const rows = db.prepare(`SELECT id, event_id, outcome, user_id, amount_cents, message, created_at
      FROM stripe_webhook_events WHERE outcome IN (${marks})`).all(...SETTLED_OUTCOMES);
    for (const r of rows) {
      out.push({
        id: r.id, kind: r.outcome === 'manual-recharge' ? 'owner-recharge' : 'settled',
        userId: r.user_id || null,
        at: Number(r.created_at || 0),
        amountCents: Math.round(Number(r.amount_cents || 0)),
        // A settle / recharge row names the invoice either in its note or as
        // the event id itself (`in_…`); both are recorded facts, not guesses.
        invoiceId: invoiceIdFromMessage(r.message)
          || (/^in_[A-Za-z0-9]{8,}$/.test(String(r.event_id || '')) ? String(r.event_id) : null),
        label: r.outcome,
        // A recharge charged a card and Stripe accepted it → proof. A settle
        // moves no money, the owner only states it was collected elsewhere →
        // a hint for the owner to confirm, never an automatic archive.
        proof: r.outcome === 'manual-recharge',
      });
    }
  } catch (_) {}

  try {
    if (tableExists(db, 'payment_coverage')) {
      const rows = db.prepare(`SELECT user_id, last_payment_at, last_amount_cents, last_invoice_id, source
        FROM payment_coverage WHERE COALESCE(last_payment_at, 0) > 0`).all();
      for (const r of rows) {
        out.push({
          id: `coverage:${r.user_id}`, kind: r.source || 'coverage',
          userId: r.user_id || null,
          at: Number(r.last_payment_at || 0),
          amountCents: Math.round(Number(r.last_amount_cents || 0)),
          invoiceId: r.last_invoice_id || null,
          label: 'coverage counter',
          // A rolled-up counter, not a payment row: never archives on its own.
          proof: false,
        });
      }
    }
  } catch (_) {}

  return out;
}

function normalizeFailure(row) {
  const id = String(row.id || '');
  return {
    id,
    eventId: row.event_id || id,
    userId: row.user_id ? String(row.user_id) : null,
    at: Number(row.created_at || 0),
    amountCents: Math.round(Number(row.amount_cents || 0)),
    invoiceId: invoiceIdFromMessage(row.message),
    eventType: row.event_type || null,
    message: row.message || null,
  };
}

/**
 * Is `success` proof that `failure`'s money was collected? Strict on purpose —
 * every branch below is a fact, not an inference.
 */
function resolves(failure, success) {
  if (!failure || !success) return false;
  if (!failure.userId || !success.userId) return false;
  if (failure.userId !== success.userId) return false;
  const fAt = Number(failure.at || 0);
  const sAt = Number(success.at || 0);
  if (!sAt || !fAt) return false;
  if (sAt < fAt) return false;
  if (sAt - fAt > MATCH_WINDOW_SECONDS) return false;
  // Same invoice is the strongest possible identity — use it whenever both
  // sides carry one, and refuse to fall back to amount in that case.
  if (failure.invoiceId && success.invoiceId) return failure.invoiceId === success.invoiceId;
  // A settle/recharge row always carries the invoice id in its message, so a
  // failure that names an invoice can still only be cleared by that invoice.
  if (failure.invoiceId && !success.invoiceId) return false;
  // The failure names no invoice (e.g. a bare card decline): the only honest
  // match left is the exact same amount for the same account.
  return failure.amountCents > 0 && failure.amountCents === success.amountCents;
}

function prove(failure, successes, { requireProof = true } = {}) {
  let best = null;
  for (const s of successes) {
    // Auto-archiving is only ever justified by money that actually arrived.
    if (requireProof && s.proof !== true) continue;
    if (!resolves(failure, s)) continue;
    // Prefer the earliest payment at/after the decline: that is the one that
    // actually cleared it, and its id is the useful thing to name on screen.
    if (!best || s.at < best.at) best = s;
  }
  return best;
}

function resolveTag(success) {
  return `${success.kind}:${success.id}`;
}

/**
 * Reconcile every recorded decline against the payments the box has.
 * Idempotent; returns a small report rather than throwing.
 */
function reconcile(db) {
  const report = { checked: 0, resolved: 0, reverted: 0, skipped: 0, unconfirmed: [] };
  try {
    ensureSchema(db);
    if (!tableExists(db, 'stripe_webhook_events')) return report;
    const successes = collectSuccesses(db);
    const marks = FAILURE_OUTCOMES.map(() => '?').join(',');
    const rows = db.prepare(`SELECT id, event_id, event_type, outcome, user_id, amount_cents, message,
        created_at, resolved_at, resolved_by, archived_at, archived_by
      FROM stripe_webhook_events WHERE outcome IN (${marks})`).all(...FAILURE_OUTCOMES);

    const setResolved = db.prepare(`UPDATE stripe_webhook_events
      SET resolved_at = ?, resolved_by = ?, archived_at = CASE WHEN COALESCE(archived_at, 0) = 0 THEN ? ELSE archived_at END,
          archived_by = CASE WHEN COALESCE(archived_by, '') = '' THEN 'auto' ELSE archived_by END
      WHERE id = ?`);
    const clearResolved = db.prepare(`UPDATE stripe_webhook_events
      SET resolved_at = NULL, resolved_by = NULL,
          archived_at = CASE WHEN archived_by = 'auto' THEN NULL ELSE archived_at END,
          archived_by = CASE WHEN archived_by = 'auto' THEN NULL ELSE archived_by END
      WHERE id = ?`);

    for (const row of rows) {
      report.checked++;
      // An owner archive is final: the owner saw something the ledger cannot.
      // `archived_by` carries the form 'owner', 'owner:<id>' or 'owner:settle'.
      if (row.archived_at && String(row.archived_by || '').startsWith('owner')) { report.skipped++; continue; }
      const failure = normalizeFailure(row);
      const success = prove(failure, successes);
      if (success) {
        if (!row.resolved_at) {
          const at = success.at || failure.at;
          setResolved.run(at, resolveTag(success), at, row.id);
          report.resolved++;
        }
        continue;
      }
      // Previously proven, but the proving payment no longer stands (refunded,
      // cancelled, deduped away). Put the decline back on screen.
      if (row.resolved_at) {
        clearResolved.run(row.id);
        report.reverted++;
      }
      // No real payment proves this decline. If an owner-side record exists — a
      // settle, a coverage counter — say so, so the panel can offer the one
      // confirm click instead of the row vanishing on an assumption.
      const hint = prove(failure, successes, { requireProof: false });
      if (hint) {
        report.unconfirmed.push({
          failureId: row.id,
          eventId: row.event_id || row.id,
          hintBy: resolveTag(hint),
          hintAt: hint.at || null,
          hintLabel: hint.label || null,
        });
      }
    }
  } catch (err) {
    report.error = err && err.message ? err.message : String(err);
  }
  return report;
}

/**
 * Resolve a decline from a fact only Stripe holds: the invoice it names has
 * since been paid. Used by the ledger after a bounded live lookup, for declines
 * the DB-only matcher could not prove (an out-of-band settle whose note does not
 * repeat the invoice id, a retry that succeeded on Stripe's side, a second card
 * used in the hosted invoice page).
 *
 * `invoiceId` must equal the invoice the decline itself names when it names one
 * — a paid invoice for different money can never clear this decline.
 */
function resolveByInvoice(db, { id, invoiceId, at, label = 'invoice paid' } = {}) {
  ensureSchema(db);
  const row = db.prepare(`SELECT id, outcome, user_id, amount_cents, message, created_at, resolved_at
    FROM stripe_webhook_events WHERE id = ?`).get(String(id || '').trim());
  if (!row) return { ok: false, status: 404, error: 'no recorded payment attempt with that id' };
  if (!FAILURE_OUTCOMES.includes(row.outcome)) {
    return { ok: false, status: 409, error: `that attempt is a ${row.outcome}, not a decline` };
  }
  const failure = normalizeFailure(row);
  if (!invoiceId) return { ok: false, status: 400, error: 'invoiceId is required' };
  if (failure.invoiceId && failure.invoiceId !== invoiceId) {
    return { ok: false, status: 409, error: `the decline names invoice ${failure.invoiceId}, not ${invoiceId}` };
  }
  if (row.resolved_at) return { ok: true, alreadyResolved: true, id: row.id };
  const when = Number(at) || Math.floor(Date.now() / 1000);
  db.prepare(`UPDATE stripe_webhook_events
    SET resolved_at = ?, resolved_by = ?,
        archived_at = CASE WHEN COALESCE(archived_at, 0) = 0 THEN ? ELSE archived_at END,
        archived_by = CASE WHEN COALESCE(archived_by, '') = '' THEN 'auto' ELSE archived_by END
    WHERE id = ?`).run(when, `invoice:${invoiceId}`, when, row.id);
  return { ok: true, resolved: true, id: row.id, invoiceId };
}

/**
 * File every live decline that names `invoiceId` as the owner's own archive.
 * Called right after the owner settles that invoice: no card was charged, so it
 * can never auto-archive, but the owner has just stated the money is in hand and
 * that is an owner archive — final, and never reversed by a later reconcile.
 */
function archiveInvoiceFailures(db, { invoiceId, by = 'owner:settle', at } = {}) {
  ensureSchema(db);
  const inv = String(invoiceId || '').trim();
  if (!inv) return { ok: false, status: 400, error: 'invoiceId is required' };
  if (!tableExists(db, 'stripe_webhook_events')) return { ok: true, archived: 0, invoiceId: inv };
  const marks = FAILURE_OUTCOMES.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id, message FROM stripe_webhook_events
    WHERE outcome IN (${marks}) AND COALESCE(archived_at, 0) = 0`).all(...FAILURE_OUTCOMES);
  const when = Number(at) || Math.floor(Date.now() / 1000);
  const byTag = String(by).slice(0, 40) || 'owner:settle';
  const upd = db.prepare(`UPDATE stripe_webhook_events SET archived_at = ?, archived_by = ? WHERE id = ?`);
  let n = 0;
  for (const r of rows) {
    if (invoiceIdFromMessage(r.message) !== inv) continue;
    upd.run(when, byTag, r.id);
    n++;
  }
  return { ok: true, archived: n, invoiceId: inv, by: byTag };
}

/**
 * Owner archive for a decline the matcher cannot prove. Dry run unless
 * `confirm === true`; returns the row it acted on either way.
 */
function archive(db, { id, confirm = false, by = 'owner' } = {}) {
  ensureSchema(db);
  const attemptId = String(id || '').trim();
  if (!attemptId) return { ok: false, status: 400, error: 'id is required (a payment attempt id)' };
  const row = db.prepare(`SELECT id, event_id, outcome, user_id, amount_cents, message, created_at,
      resolved_at, resolved_by, archived_at, archived_by
    FROM stripe_webhook_events WHERE id = ?`).get(attemptId);
  if (!row) return { ok: false, status: 404, error: 'no recorded payment attempt with that id' };
  if (!FAILURE_OUTCOMES.includes(row.outcome)) {
    return { ok: false, status: 409, error: `that attempt is a ${row.outcome}, not a decline — nothing to archive`, attempt: row };
  }
  // What (if anything) suggests this was paid, so the confirm can say why the
  // button is being offered. Read-only and best-effort.
  let hint = null;
  try {
    if (!row.archived_at && !row.resolved_at) {
      const found = prove(normalizeFailure(row), collectSuccesses(db), { requireProof: false });
      if (found) hint = { hintBy: resolveTag(found), hintLabel: found.label || null, hintAt: found.at || null };
    }
  } catch (_) { hint = null; }
  const payload = {
    ok: true, attemptId: row.id, email: null, userId: row.user_id || null,
    amountCents: Math.round(Number(row.amount_cents || 0)),
    alreadyArchived: Boolean(row.archived_at),
    alreadyResolved: Boolean(row.resolved_at),
    resolvedBy: row.resolved_by || null,
    archivedAt: row.archived_at ? new Date(Number(row.archived_at) * 1000).toISOString() : null,
    archivedBy: row.archived_by || null,
    hint,
  };
  if (payload.alreadyArchived && row.archived_by !== 'auto') {
    return { ...payload, status: 200, dryRun: false, note: 'already archived' };
  }
  if (!confirm) {
    return {
      ...payload, status: 200, dryRun: true,
      willDo: 'hide this decline from the live failed list and keep it under Archived — no money moves and no Stripe record changes',
    };
  }
  const byTag = String(by).slice(0, 40) || 'owner';
  const when = Math.floor(Date.now() / 1000);
  db.prepare(`UPDATE stripe_webhook_events SET archived_at = ?, archived_by = ? WHERE id = ?`)
    .run(when, byTag, row.id);
  return {
    ...payload, dryRun: false, archived: true,
    archivedBy: byTag, archivedAt: new Date(when * 1000).toISOString(),
  };
}

module.exports = {
  MATCH_WINDOW_SECONDS,
  FAILURE_OUTCOMES,
  SETTLED_OUTCOMES,
  ensureSchema,
  collectSuccesses,
  normalizeFailure,
  resolves,
  prove,
  reconcile,
  resolveByInvoice,
  archiveInvoiceFailures,
  archive,
  invoiceIdFromMessage,
};
