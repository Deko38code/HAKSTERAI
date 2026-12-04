'use strict';

/**
 * spendProjection — what a deposit buys, and what it earns us.
 *
 * Owner, 2026-12-05: "add spending rates what users and i will make if make deposits".
 *
 * Two questions, one arithmetic, never two answers:
 *   the depositor — how many AI calls a dollar buys and what those calls are worth to them;
 *   the house     — what is left after the card fee and the cost of serving those calls.
 *
 * Every constant is imported from priceMargin.js rather than restated, so a projection can never
 * disagree with the audit or the shelf. Nothing here sets, suggests or changes a price (§19.3,
 * §19.4, §26, §56.6): it measures the catalogue that is already live. Cash cost is the quota lanes'
 * $0/token, but the list-price basis is reported beside it, because that is the stricter reading
 * and a projection that only shows the flattering one is a fumble (§10, §13, §50.1).
 */

const pm = require('./priceMargin');

const {
  listCostPerCall,
  processorFeeCents,
  CARD_FEE_CENTS,
  PROCESSOR_PCT,
  PROCESSOR_FIXED_CENTS,
  FLOOR_RATIO,
  BASES,
} = pm;

// The catalogue's measured call size, and the monthly ladder's own arithmetic
// (index.js CALL_LADDER: calls = floor((amount − 45) / 1.04)). 1.04c is a call
// priced at exactly FLOOR_RATIO × the $0.00208 list basis — the shelf's floor.
const SHELF_CALL_CENTS = FLOOR_RATIO * (BASES.catalog.perCallUsd * 100);

const cents = (usd) => Math.round(Number(usd || 0) * 100);
const money = (c) => Number((Number(c || 0) / 100).toFixed(2));

/**
 * How many calls a deposit grants at the shelf's own floor rate.
 * Rounded down, never up: we never promise a call the money does not cover.
 */
function callsForDeposit(netCents, callCents = SHELF_CALL_CENTS) {
  if (!Number.isFinite(netCents) || netCents <= 0) return 0;
  return Math.max(0, Math.floor(netCents / callCents));
}

/**
 * One deposit, both sides of the ledger.
 *
 * @param {number} depositCents        what the customer pays
 * @param {number} perCallUsd          serving cost per call (default: catalogue list basis)
 * @param {number} avgInTok/avgOutTok  for the token volume the depositor receives
 * @param {string} feeBasis            'processor' (2.9 % + 30c) or 'flat' (the catalogue's 45c)
 */
function projectDeposit(opts = {}) {
  const deposit = Math.max(0, Math.round(Number(opts.depositCents) || 0));
  const perCallUsd = Number.isFinite(Number(opts.perCallUsd))
    ? Number(opts.perCallUsd)
    : BASES.catalog.perCallUsd;
  const feeBasis = opts.feeBasis === 'flat' ? 'flat' : 'processor';
  const feeCents = deposit <= 0
    ? 0
    : (feeBasis === 'flat' ? CARD_FEE_CENTS : processorFeeCents(deposit));
  const netCents = Math.max(0, deposit - feeCents);
  const calls = callsForDeposit(netCents);

  const costCents = calls * (perCallUsd * 100);
  const profitCents = netCents - costCents;
  const marginPct = netCents > 0 ? Number(((profitCents / netCents) * 100).toFixed(1)) : 0;
  const ratio = costCents > 0 ? Number((netCents / costCents).toFixed(2)) : null;

  const avgInTok = Number.isFinite(Number(opts.avgInTok)) ? Number(opts.avgInTok) : 6643;
  const avgOutTok = Number.isFinite(Number(opts.avgOutTok)) ? Number(opts.avgOutTok) : 523;

  // What the depositor's calls are worth if they had paid the model's list price — the honest
  // "what you get for your dollar" figure, computed from the same call size, never a marketing number.
  const listValueCents = calls * (BASES.catalog.perCallUsd * 100);
  // What the depositor pays relative to the model's list price for the calls they receive. At the
  // shelf's 5:1 floor this is ~5x — stated plainly, because a projection that hides the multiple
  // is a marketing number, not accounting (§10, §13).
  const payMultiple = listValueCents > 0 ? Number((deposit / listValueCents).toFixed(1)) : null;

  return {
    depositCents: deposit,
    depositUsd: money(deposit),
    feeBasis,
    feeCents,
    netCents,
    netUsd: money(netCents),
    // ── what the depositor receives ──
    user: {
      calls,
      inTokens: calls * avgInTok,
      outTokens: calls * avgOutTok,
      listValueUsd: money(listValueCents),
      payMultipleVsList: payMultiple,
      centsPerCall: calls > 0 ? Number((deposit / calls).toFixed(2)) : null,
    },
    // ── what the house keeps ──
    house: {
      perCallUsd,
      costUsd: Number((costCents / 100).toFixed(4)),
      profitCents: Math.round(profitCents),
      profitUsd: money(profitCents),
      marginPct,
      ratio,
      atFloor: ratio != null && ratio >= FLOOR_RATIO,
    },
  };
}

/**
 * The same arithmetic across a ladder of deposits, so the owner can read the shelf at a glance.
 * Amounts are cents; a default ladder spans the cheapest rung to a bulk deposit.
 */
function projectSchedule(opts = {}) {
  const amounts = Array.isArray(opts.amounts) && opts.amounts.length
    ? opts.amounts
    : [145, 245, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
  const rows = amounts
    .map((c) => projectDeposit({ ...opts, depositCents: c }))
    .filter((r) => r.depositCents > 0);
  return {
    generatedAt: new Date().toISOString(),
    floorRatio: FLOOR_RATIO,
    shelfCallCents: Number(SHELF_CALL_CENTS.toFixed(3)),
    perCallUsd: Number.isFinite(Number(opts.perCallUsd)) ? Number(opts.perCallUsd) : BASES.catalog.perCallUsd,
    rows,
  };
}

/**
 * What the book looks like right now, per account: what each plan sold for, what it allowed, what
 * was actually used, and what that leaves us. `priceCentsFor(plan)` and `limitFor(user)` are
 * supplied by the caller from the live catalogue and the live enforcement (an override already
 * applied), so this module never holds a second copy of either (§26.5 — a new plan is data, not a
 * code change).
 */
function userLedger(opts = {}) {
  const users = Array.isArray(opts.users) ? opts.users : [];
  const priceCentsFor = typeof opts.priceCentsFor === 'function' ? opts.priceCentsFor : () => null;
  const limitFor = typeof opts.limitFor === 'function' ? opts.limitFor : () => null;
  const perCallUsd = Number.isFinite(Number(opts.perCallUsd)) ? Number(opts.perCallUsd) : BASES.catalog.perCallUsd;

  const rows = users.map((u) => {
    const plan = String((u && u.plan) || 'free').toLowerCase();
    const shelfCents = priceCentsFor(plan);
    const limit = limitFor(u);
    const used = Math.max(0, Number(u && u.usage_count) || 0);
    const credits = Math.max(0, Number(u && u.token_balance) || 0);
    const allowance = limit == null ? null : Number(limit);
    const remaining = allowance == null ? null : Math.max(0, allowance - used);
    const utilizationPct = allowance ? Number(((used / allowance) * 100).toFixed(1)) : null;

    const feeCents = shelfCents > 0 ? processorFeeCents(shelfCents) : 0;
    const netCents = Math.max(0, (shelfCents || 0) - feeCents);
    // Served calls are what the account actually consumed; a purchase that was never used costs
    // nothing to serve, and the row says so instead of crediting an unused allowance as profit
    // already banked (§10 — measured, never assumed).
    const servedCalls = used;
    const costCents = servedCalls * (perCallUsd * 100);
    const profitCents = netCents - costCents;
    const marginPct = netCents > 0 ? Number(((profitCents / netCents) * 100).toFixed(1)) : null;

    return {
      id: u && u.id != null ? String(u.id).slice(0, 8) : null,     // an id, never an email (§25)
      plan,
      shelfCents: shelfCents == null ? null : shelfCents,
      shelfUsd: shelfCents == null ? null : money(shelfCents),
      feeCents,
      netCents,
      netUsd: money(netCents),
      allowance,
      used,
      remaining,
      tokenCredits: credits,
      utilizationPct,
      costUsd: Number((costCents / 100).toFixed(4)),
      profitCents: Math.round(profitCents),
      profitUsd: money(profitCents),
      marginPct,
    };
  });

  const paid = rows.filter((r) => (r.shelfCents || 0) > 0);
  // Totals are summed in cents (integers) and converted once, so no rounding step in a row can
  // compound into a different figure at the bottom of the table.
  const totRevenueCents = paid.reduce((s, r) => s + (r.shelfCents || 0), 0);
  const totNetCents = paid.reduce((s, r) => s + r.netCents, 0);
  const totCostCents = paid.reduce((s, r) => s + Math.round(r.costUsd * 100), 0);
  const totProfitCents = paid.reduce((s, r) => s + r.profitCents, 0);
  return {
    generatedAt: new Date().toISOString(),
    perCallUsd,
    accounts: rows.length,
    paidAccounts: paid.length,
    totals: {
      revenueCents: totRevenueCents,
      revenueUsd: money(totRevenueCents),
      netCents: totNetCents,
      netUsd: money(totNetCents),
      servedCalls: paid.reduce((s, r) => s + r.used, 0),
      costUsd: Number((totCostCents / 100).toFixed(4)),
      profitCents: totProfitCents,
      profitUsd: money(totProfitCents),
      // Margin on the whole paid book, from the totals — not an average of per-row percentages,
      // which a single tiny row can drag anywhere.
      marginPct: totNetCents > 0 ? Number(((totProfitCents / totNetCents) * 100).toFixed(1)) : null,
    },
    rows,
  };
}

module.exports = {
  projectDeposit,
  projectSchedule,
  userLedger,
  callsForDeposit,
  SHELF_CALL_CENTS,
};
