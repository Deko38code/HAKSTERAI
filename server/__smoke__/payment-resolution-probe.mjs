#!/usr/bin/env node
// payment-resolution-probe — proves a cleared decline clears itself.
//
// Why this exists (owner, 2026-12-28): "need it to know when same user charge
// has been resolved to clear the sitting failed one that has new one paid and
// fixed … archive card". A refused card lived in `stripe_webhook_events`
// forever; once the same money was collected, the old decline still sat in the
// live list and in the "Declined attempts" total, so the panel could not answer
// "is anything still owed?". server/src/paymentResolution.js fixes that. These
// are the rules it must hold:
//
//   1. a decline resolves only on PROOF — same account, and the same Stripe
//      invoice on both sides (or an exact amount match when the failure names
//      no invoice);
//   2. a payment from before the decline never clears it, and nothing outside
//      45 days does either;
//   3. a different account never clears it;
//   4. resolution archives the row automatically and is idempotent — but ONLY on
//      a payment that actually succeeded; a settle or a coverage counter is a
//      confirm-archive hint, never an automatic file;
//   5. if the proving payment is later refunded, the archive is reversed and
//      the decline is live again;
//   6. the owner can archive an unprovable decline, and that archive is final;
//   7. archiving touches no money — it only writes the archive columns.
//
// Runs entirely against an in-memory database; it never touches the live one.
// Run: node server/__smoke__/payment-resolution-probe.mjs
import Database from 'better-sqlite3';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const require = createRequire(path.join(ROOT, 'server/'));

const res = require(path.join(ROOT, 'server/src/paymentResolution.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); }
};

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const HOUR = 3600;

// The live shape: the event log as it existed before this feature (no archive
// columns), so ensureSchema() has to migrate it additively.
function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE payments (
      id TEXT PRIMARY KEY, user_id TEXT, amount REAL DEFAULT 0, currency TEXT DEFAULT 'USD',
      plan TEXT, billing_cycle TEXT DEFAULT 'monthly', status TEXT DEFAULT 'completed',
      payment_method TEXT, provider_id TEXT, description TEXT, metadata TEXT, duplicate_of TEXT,
      created_at INTEGER DEFAULT (unixepoch()), completed_at INTEGER);
    CREATE TABLE payment_coverage (
      user_id TEXT PRIMARY KEY, paid_through INTEGER, covered_from INTEGER, last_payment_at INTEGER,
      last_amount_cents INTEGER, last_currency TEXT, last_payment_id TEXT, last_invoice_id TEXT,
      source TEXT, note TEXT, updated_at INTEGER DEFAULT (unixepoch()));
    CREATE TABLE stripe_webhook_events (
      id TEXT PRIMARY KEY, event_id TEXT, event_type TEXT, outcome TEXT, session_id TEXT,
      user_id TEXT, plan TEXT, amount_cents INTEGER, message TEXT, created_at INTEGER);
  `);
  return db;
}

function failure(db, { id, user, amountCents, message, at }) {
  db.prepare(`INSERT INTO stripe_webhook_events
    (id, event_id, event_type, outcome, session_id, user_id, plan, amount_cents, message, created_at)
    VALUES (?, ?, 'invoice.payment_failed', 'payment-failed', NULL, ?, 'lite', ?, ?, ?)`)
    .run(id, id, user, amountCents, message, at);
}

function payment(db, { id, user, amountCents, invoiceId, at, status = 'completed', duplicateOf = null }) {
  db.prepare(`INSERT INTO payments
    (id, user_id, amount, currency, plan, billing_cycle, status, payment_method, provider_id, description, metadata, duplicate_of, created_at, completed_at)
    VALUES (?, ?, ?, 'usd', 'lite', 'monthly', ?, 'stripe', ?, 'Stripe renewal', '{}', ?, ?, ?)`)
    .run(id, user, amountCents / 100, status, invoiceId, duplicateOf, at, at);
}

const rowOf = (db, id) => db.prepare('SELECT * FROM stripe_webhook_events WHERE id = ?').get(id);

// ── 1. additive migration ──────────────────────────────────────────────────
console.log('— ensureSchema is additive and idempotent —');
{
  const db = freshDb();
  failure(db, { id: 'evt_old:payment-failed', user: 'u1', amountCents: 345, message: 'declined', at: NOW - HOUR });
  res.ensureSchema(db);
  res.ensureSchema(db);
  const cols = db.prepare('PRAGMA table_info(stripe_webhook_events)').all().map(c => c.name);
  ok('archive columns exist', ['resolved_at', 'resolved_by', 'archived_at', 'archived_by'].every(c => cols.includes(c)));
  ok('existing row survived the migration', Boolean(rowOf(db, 'evt_old:payment-failed')));
}

// ── 2. the real case: declined, then paid, same invoice ────────────────────
console.log('— a decline clears when the same charge is paid —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, {
    id: 'evt_f1:payment-failed', user: 'u1', amountCents: 345,
    message: 'invoice in_1AbCdEfGh declined: card_declined — invoice in_1AbCdEfGh', at: NOW - 2 * DAY,
  });
  payment(db, { id: 'rcpt_paid', user: 'u1', amountCents: 345, invoiceId: 'in_1AbCdEfGh', at: NOW - DAY });

  const report = res.reconcile(db);
  const row = rowOf(db, 'evt_f1:payment-failed');
  ok('reconcile reports the resolution', report.resolved === 1, JSON.stringify(report));
  ok('decline is marked resolved', Boolean(row.resolved_at));
  ok('the resolving payment is named', String(row.resolved_by).includes('rcpt_paid'), row.resolved_by);
  ok('decline is archived automatically', Boolean(row.archived_at) && row.archived_by === 'auto');
  ok('no money column was written', Number(row.amount_cents) === 345 && row.outcome === 'payment-failed');

  const again = res.reconcile(db);
  ok('reconcile is idempotent', again.resolved === 0 && Boolean(rowOf(db, 'evt_f1:payment-failed').resolved_at));
}

// ── 3. a payment from before the decline proves nothing ────────────────────
console.log('— time ordering is enforced —');
{
  const db = freshDb();
  res.ensureSchema(db);
  payment(db, { id: 'rcpt_old', user: 'u1', amountCents: 345, invoiceId: 'in_1AbCdEfGh', at: NOW - 10 * DAY });
  failure(db, {
    id: 'evt_f2:payment-failed', user: 'u1', amountCents: 345,
    message: 'declined: card_declined on invoice in_1AbCdEfGh', at: NOW - 2 * DAY,
  });
  const report = res.reconcile(db);
  const row = rowOf(db, 'evt_f2:payment-failed');
  ok('an earlier payment does not clear a later decline', report.resolved === 0 && !row.resolved_at && !row.archived_at);
}

// ── 4. outside 45 days is different money ──────────────────────────────────
console.log('— the freshness window is enforced —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f3:payment-failed', user: 'u1', amountCents: 345, message: 'declined, no invoice given', at: NOW - 60 * DAY });
  payment(db, { id: 'rcpt_late', user: 'u1', amountCents: 345, invoiceId: null, at: NOW - DAY });
  const report = res.reconcile(db);
  ok('a payment 59 days later does not clear the decline', report.resolved === 0);
}

// ── 5. no invoice on the failure → exact amount only ──────────────────────
console.log('— an invoice-less decline needs an exact amount match —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f4:payment-failed', user: 'u2', amountCents: 1200, message: 'card_declined', at: NOW - 3 * HOUR });
  payment(db, { id: 'rcpt_wrong', user: 'u2', amountCents: 999, invoiceId: 'in_1ZzZzZzZz', at: NOW - HOUR });
  ok('a different amount does not clear it', res.reconcile(db).resolved === 0 && !rowOf(db, 'evt_f4:payment-failed').resolved_at);

  payment(db, { id: 'rcpt_exact', user: 'u2', amountCents: 1200, invoiceId: 'in_1YyYyYyYy', at: NOW - HOUR });
  ok('the exact same amount does clear it', res.reconcile(db).resolved === 1 && Boolean(rowOf(db, 'evt_f4:payment-failed').resolved_at));
}

// ── 6. a different account never clears it ─────────────────────────────────
console.log('— identity is enforced —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f5:payment-failed', user: 'uA', amountCents: 345, message: 'declined on in_1AaAaAaAa', at: NOW - DAY });
  payment(db, { id: 'rcpt_other', user: 'uB', amountCents: 345, invoiceId: 'in_1AaAaAaAa', at: NOW - HOUR });
  ok('another account cannot clear this decline', res.reconcile(db).resolved === 0);

  failure(db, { id: 'evt_f6:payment-failed', user: null, amountCents: 345, message: 'declined on in_1BbBbBbBb', at: NOW - DAY });
  payment(db, { id: 'rcpt_anon', user: 'uB', amountCents: 345, invoiceId: 'in_1BbBbBbBb', at: NOW - HOUR });
  ok('an unattributed decline is not guessed at', res.reconcile(db).resolved === 0 && !rowOf(db, 'evt_f6:payment-failed').resolved_at);
}

// ── 7. a refund puts the decline back on screen ───────────────────────────
console.log('— a refunded payment reverses its own archive —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f7:payment-failed', user: 'u3', amountCents: 345, message: 'declined on in_1CcCcCcCc', at: NOW - 2 * DAY });
  payment(db, { id: 'rcpt_refunded', user: 'u3', amountCents: 345, invoiceId: 'in_1CcCcCcCc', at: NOW - DAY });
  res.reconcile(db);
  ok('first pass archived it', Boolean(rowOf(db, 'evt_f7:payment-failed').archived_at));

  db.prepare("UPDATE payments SET status = 'refunded' WHERE id = 'rcpt_refunded'").run();
  const report = res.reconcile(db);
  const row = rowOf(db, 'evt_f7:payment-failed');
  ok('the reversal is reported', report.reverted === 1, JSON.stringify(report));
  ok('the decline is live again', !row.resolved_at && !row.archived_at && !row.archived_by);
}

// ── 8. owner archive is final, dry run first ───────────────────────────────
console.log('— owner archive files an unprovable decline, and it stays filed —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f8:payment-failed', user: 'u4', amountCents: 5000, message: 'card_declined, paid in cash instead', at: NOW - DAY });

  const dry = res.archive(db, { id: 'evt_f8:payment-failed' });
  ok('dry run reports what it will do', dry.ok && dry.dryRun === true);
  ok('dry run carries no hint for an unprovable decline', dry.hint === null);
  ok('dry run writes nothing', !rowOf(db, 'evt_f8:payment-failed').archived_at);
  ok('dry run names no charge', /no money moves/i.test(dry.willDo || ''));

  const done = res.archive(db, { id: 'evt_f8:payment-failed', confirm: true, by: 'owner:u_owner' });
  ok('confirm archives it', done.ok && done.archived === true);
  const row = rowOf(db, 'evt_f8:payment-failed');
  ok('archive is attributed to the owner', row.archived_by === 'owner:u_owner' && Boolean(row.archived_at));
  ok('an owner archive is not marked resolved', !row.resolved_at);

  ok('the confirm reports what it wrote', done.archivedBy === 'owner:u_owner' && Boolean(done.archivedAt));
  const after = res.reconcile(db);
  ok('reconcile never reverses an owner archive', Boolean(rowOf(db, 'evt_f8:payment-failed').archived_at));
  ok('and never re-offers an owner archive as a hint', after.skipped === 1 && after.unconfirmed.length === 0, JSON.stringify(after));
}

// ── 9. refusals ────────────────────────────────────────────────────────────
console.log('— archive refuses what it cannot file —');
{
  const db = freshDb();
  res.ensureSchema(db);
  db.prepare(`INSERT INTO stripe_webhook_events (id, event_id, event_type, outcome, user_id, amount_cents, message, created_at)
    VALUES ('evt_ok:plan-activated', 'evt_ok', 'invoice.paid', 'plan-activated', 'u1', 345, 'paid', ?)`).run(NOW);

  ok('unknown attempt → 404', res.archive(db, { id: 'nope' }).status === 404);
  ok('missing id → 400', res.archive(db, {}).status === 400);
  const notFailure = res.archive(db, { id: 'evt_ok:plan-activated', confirm: true });
  ok('a successful event is not archivable', notFailure.ok === false && notFailure.status === 409);
  ok('and nothing was written to it', !rowOf(db, 'evt_ok:plan-activated').archived_at);
}

// ── 10. a settle moves no money, so it only offers a confirm ───────────────
console.log('— a settle is a hint, never an automatic archive —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f9:payment-failed', user: 'u5', amountCents: 345, message: 'declined on in_1DdDdDdDd', at: NOW - 2 * DAY });
  db.prepare(`INSERT INTO stripe_webhook_events (id, event_id, event_type, outcome, user_id, amount_cents, message, created_at)
    VALUES ('evt_s1:settled-out-of-band', 'evt_s1', 'admin.settle', 'settled-out-of-band', 'u5', 345,
      'invoice in_1DdDdDdDd marked paid out of band', ?)`).run(NOW - HOUR);

  const report = res.reconcile(db);
  const row = rowOf(db, 'evt_f9:payment-failed');
  ok('a settle alone does not archive the decline', report.resolved === 0 && !row.archived_at && !row.resolved_at, JSON.stringify(report));
  ok('it is reported as unconfirmed', report.unconfirmed.length === 1 && String(report.unconfirmed[0].eventId).startsWith('evt_f9'), JSON.stringify(report.unconfirmed));
  ok('the hint names the settle', String(report.unconfirmed[0].hintBy).startsWith('settled:'), report.unconfirmed[0] && report.unconfirmed[0].hintBy);

  const confirmDry = res.archive(db, { id: 'evt_f9:payment-failed' });
  ok('the dry run says why it is offered', Boolean(confirmDry.hint) && String(confirmDry.hint.hintBy).startsWith('settled:'), JSON.stringify(confirmDry.hint));
  const filed = res.archive(db, { id: 'evt_f9:payment-failed', confirm: true, by: 'owner:confirm-settle' });
  ok('the owner confirms it into the archive', filed.ok && filed.archived === true);
  const after = rowOf(db, 'evt_f9:payment-failed');
  ok('it is filed as the owner\'s', after.archived_by === 'owner:confirm-settle' && Boolean(after.archived_at));
  ok('and reconcile leaves it filed', res.reconcile(db).reverted === 0 && Boolean(rowOf(db, 'evt_f9:payment-failed').archived_at));
}

// ── 10b. a recharge that Stripe accepted is a payment and does archive ─────
console.log('— a recharge that went through clears the decline —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f11:payment-failed', user: 'u7', amountCents: 900, message: 'declined on in_1GgGgGgGg', at: NOW - 2 * DAY });
  db.prepare(`INSERT INTO stripe_webhook_events (id, event_id, event_type, outcome, user_id, amount_cents, message, created_at)
    VALUES ('evt_r1:manual-recharge', 'evt_r1', 'admin.recharge', 'manual-recharge', 'u7', 900,
      'owner recharged invoice in_1GgGgGgGg — paid', ?)`).run(NOW - HOUR);
  const report = res.reconcile(db);
  const row = rowOf(db, 'evt_f11:payment-failed');
  ok('the successful recharge resolves it', report.resolved === 1 && Boolean(row.resolved_at), JSON.stringify(report));
  ok('and archives it with the recharge as proof', Boolean(row.archived_at) && String(row.resolved_by).startsWith('owner-recharge:'), row.resolved_by);
  ok('nothing is left unconfirmed', (report.unconfirmed || []).length === 0);
}

// ── 10c. the coverage counter is a summary, not a payment ───────────────────
console.log('— a coverage counter alone never files a decline —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f12:payment-failed', user: 'u8', amountCents: 1500, message: 'card_declined', at: NOW - 2 * DAY });
  db.prepare(`INSERT INTO payment_coverage (user_id, paid_through, covered_from, last_payment_at, last_amount_cents,
      last_currency, last_payment_id, last_invoice_id, source, note, updated_at)
    VALUES ('u8', ?, ?, ?, 1500, 'USD', 'pi_manual', 'in_1HhHhHhHh', 'stripe', 'set by hand', ?)`)
    .run(NOW + 20 * DAY, NOW - HOUR, NOW - HOUR, NOW - HOUR);
  const report = res.reconcile(db);
  ok('the counter does not archive the decline', report.resolved === 0 && !rowOf(db, 'evt_f12:payment-failed').archived_at);
  ok('it is offered as a hint instead', report.unconfirmed.length === 1, JSON.stringify(report.unconfirmed));
}

// ── 10d. the owner settling an invoice files its declines, finally ─────────
console.log('— a settle files the invoice it settled, as the owner —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, { id: 'evt_f13:payment-failed', user: 'u9', amountCents: 700, message: 'declined on in_1IiIiIiIi', at: NOW - DAY });
  failure(db, { id: 'evt_f14:payment-failed', user: 'u9', amountCents: 700, message: 'declined on in_1JjJjJjJj', at: NOW - DAY });

  const filed = res.archiveInvoiceFailures(db, { invoiceId: 'in_1IiIiIiIi', by: 'owner:settle', at: NOW });
  ok('only the matching invoice is filed', filed.archived === 1, JSON.stringify(filed));
  const hit = rowOf(db, 'evt_f13:payment-failed');
  const miss = rowOf(db, 'evt_f14:payment-failed');
  ok('the settled decline is archived by the owner', Boolean(hit.archived_at) && hit.archived_by === 'owner:settle');
  ok('the other decline is untouched', !miss.archived_at);
  ok('it is not marked resolved', !hit.resolved_at);
  ok('reconcile never reverses it', res.reconcile(db).reverted === 0 && Boolean(rowOf(db, 'evt_f13:payment-failed').archived_at));
  ok('no invoice → 400', res.archiveInvoiceFailures(db, {}).status === 400);
}

// ── 11. a paid invoice at Stripe clears a decline the ledger cannot match ──
console.log('— an invoice Stripe reports paid is proof of its own —');
{
  const db = freshDb();
  res.ensureSchema(db);
  failure(db, {
    id: 'evt_f10:payment-failed', user: 'u6', amountCents: 300,
    message: 'invoice in_1EeEeEeEe failed (attempt 1); subscription is past_due', at: NOW - 2 * DAY,
  });

  const wrong = res.resolveByInvoice(db, { id: 'evt_f10:payment-failed', invoiceId: 'in_1FfFfFfFf', at: NOW });
  ok('a different invoice cannot clear this decline', wrong.ok === false && wrong.status === 409);
  ok('and nothing was written', !rowOf(db, 'evt_f10:payment-failed').resolved_at);

  const done = res.resolveByInvoice(db, { id: 'evt_f10:payment-failed', invoiceId: 'in_1EeEeEeEe', at: NOW - HOUR, label: 'paid at Stripe' });
  const row = rowOf(db, 'evt_f10:payment-failed');
  ok('the matching paid invoice resolves it', done.ok && done.resolved === true);
  ok('it is archived with the invoice as proof', Boolean(row.archived_at) && row.archived_by === 'auto'
    && String(row.resolved_by).startsWith('invoice:in_1EeEeEeEe'), row.resolved_by);

  const twice = res.resolveByInvoice(db, { id: 'evt_f10:payment-failed', invoiceId: 'in_1EeEeEeEe', at: NOW });
  ok('repeating it is a no-op', twice.ok === true && twice.alreadyResolved === true);

  db.prepare(`INSERT INTO stripe_webhook_events (id, event_id, event_type, outcome, user_id, amount_cents, message, created_at)
    VALUES ('evt_ok:plan-activated', 'evt_ok', 'invoice.paid', 'plan-activated', 'u6', 300, 'paid', ?)`).run(NOW);
  const settledRow = res.resolveByInvoice(db, { id: 'evt_ok:plan-activated', invoiceId: 'in_1EeEeEeEe', at: NOW });
  ok('a non-decline cannot be "resolved"', settledRow.ok === false && settledRow.status === 409);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
