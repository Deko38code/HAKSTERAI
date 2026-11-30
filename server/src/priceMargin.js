'use strict';

/**
 * Price-and-margin audit — read-only accounting for every price on the shelf.
 *
 * Owner, 2026-11-30: "make sure all prices are in our profit range with our deepseek and codex
 * pro auth with our data and stats what we charge is in admin make sure we will make profit".
 *
 * It answers one question per price: what do we charge, what does serving it cost, and is the
 * ratio above our floor. Three cost bases are reported side by side so the answer cannot be
 * flattered by picking one (§10, §13, §50.1):
 *
 *   catalog   — the conservative list-price basis the catalog was sized on: the cheapest paid
 *               lane's list price, $0.28/M in + $0.42/M out at the measured 6,643 in / 523 out
 *               tokens a call = $0.00208 a call. This is a stress test, not what we pay.
 *   measured  — the same list price applied to THIS box's recorded average call size today.
 *               The ledger's average input has grown well past 6,643, so this basis is stricter
 *               than the catalog's and is the honest "if we were paying list price" reading.
 *   cash      — what the lanes we actually run on cost per token: $0.00. Each call is served on
 *               the Ollama cloud request quota (deepseek-v4.1-flash:cloud) or Codex Pro
 *               (unlimited) with a subscription we already pay, so the marginal cash cost of a
 *               call is zero (§26.2, §26.7).
 *
 * A price is PROFIT at >= 5:1, THIN between 1:1 and 5:1 (still profitable, below policy floor),
 * and LOSS below 1:1. Nothing here changes a price, a plan, a route or a model (§19.3, §22.4,
 * §26) — it only measures what the catalog already says.
 */

// The $0.45 card-processing fee that every paid price carries (see index.js pricing notes).
const CARD_FEE_CENTS = 45;
// Policy floor: revenue net of the card fee must be at least 5x the serving cost.
const FLOOR_RATIO = 5;
// List price of the cheapest paid lane, per million tokens (DeepSeek cloud list).
const LIST_IN_USD_PER_MTOK = 0.28;
const LIST_OUT_USD_PER_MTOK = 0.42;
// The call size the catalog's $0.00208 basis was measured at.
const CATALOG_CALL = { inTok: 6643, outTok: 523 };
// A per-day allowance plan is annualised at the same 30.4 days the catalog note used.
const DAYS_PER_MONTH = 30.4;
// The longest month a customer can be metered for. A per-day allowance resets on the calendar,
// so the worst case a plan can be charged for is 31 days — not the 30.4-day average. Using the
// average understates the worst month by ~2 %, which is enough to hide a price sitting on the
// floor (Try Me Now: 1,520 calls at 5.06:1 becomes 1,550 at 4.96:1).
const MAX_DAYS_IN_MONTH = 31;

function listCostPerCall(inTok, outTok) {
  const t = (Number(inTok) || 0) * (LIST_IN_USD_PER_MTOK / 1e6)
    + (Number(outTok) || 0) * (LIST_OUT_USD_PER_MTOK / 1e6);
  return Number(t.toFixed(8));
}

const BASES = {
  catalog: { perCallUsd: listCostPerCall(CATALOG_CALL.inTok, CATALOG_CALL.outTok), label: 'catalog list basis ($0.00208/call)' },
  measured: { perCallUsd: null, label: 'measured call size at list price' },
  cash: { perCallUsd: 0, label: 'quota lanes ($0/token)' },
};

/**
 * How many AI calls a price grants in one month.
 * Mirrors planCallLimit / planDailyCallLimit / the per-seat seat override in index.js, so the
 * audit and the enforcement can never disagree.
 */
function monthlyAllowance(plan, price, callLimits, daysInMonth) {
  if (!plan || !price || typeof price !== 'object') return null;
  const seats = Math.round(Number(price.fixedSeats) || 0);
  if (seats > 0) return seats * (Math.round(Number(price.seatsIncluded) || 0) || 1000);
  const perDay = Number(price.callsPerDay);
  if (Number.isFinite(perDay) && perDay > 0) {
    const days = Number.isFinite(daysInMonth) && daysInMonth > 0 ? daysInMonth : DAYS_PER_MONTH;
    return Math.round(perDay * days);
  }
  if (Number.isFinite(price.tokens) && price.tokens > 0) return Number(price.tokens);
  // Plans without a token count are capped by plan id; tracker plans enforce their accountPlan.
  const ids = [String(plan.id || '').toLowerCase(), String(plan.accountPlan || '').toLowerCase()];
  for (const id of ids) {
    if (id && Object.prototype.hasOwnProperty.call(callLimits, id)) return callLimits[id];
  }
  return null; // uncapped — reported, never guessed
}

function verdictFor(ratio) {
  if (ratio === Infinity) return 'PROFIT'; // zero cash cost — every dollar of net is margin
  if (!Number.isFinite(ratio)) return 'UNKNOWN';
  if (ratio >= FLOOR_RATIO) return 'PROFIT';
  if (ratio >= 1) return 'THIN';
  return 'LOSS';
}

/**
 * @param {Array} catalog      PRICING_CATALOG from index.js
 * @param {Object} callLimits  CAPPED_PLAN_CALL_LIMITS
 * @param {Object} measured    { avgInTok, avgOutTok, calls, recordedCostUsd }
 */
function auditCatalog(catalog, callLimits, measured) {
  // Fall back to the catalog's measured call size only when the ledger has nothing to say.
  // A recorded average of exactly 0 tokens is a real reading and is kept, not replaced.
  const num = (v) => (v == null || v === '' ? null : Number(v));
  const mIn = num(measured && measured.avgInTok);
  const mOut = num(measured && measured.avgOutTok);
  const avgIn = Number.isFinite(mIn) && mIn >= 0 ? mIn : CATALOG_CALL.inTok;
  const avgOut = Number.isFinite(mOut) && mOut >= 0 ? mOut : CATALOG_CALL.outTok;
  const measuredPerCall = listCostPerCall(avgIn, avgOut);
  const bases = {
    catalog: { ...BASES.catalog },
    measured: { perCallUsd: measuredPerCall, label: `measured ${Math.round(avgIn)} in / ${Math.round(avgOut)} out at list price` },
    cash: { ...BASES.cash },
  };

  const rows = [];
  for (const plan of (Array.isArray(catalog) ? catalog : [])) {
    if (!plan || typeof plan !== 'object') continue;
    for (const price of (Array.isArray(plan.prices) ? plan.prices : [])) {
      if (!price || typeof price !== 'object') continue;
      const shelfCents = Math.round(Number(price.amount) || 0);
      const months = price.billingCycle === 'yearly' ? 12 : 1;
      const fee = shelfCents > 0 ? CARD_FEE_CENTS : 0;
      const netCents = Math.max(0, shelfCents - fee);
      const monthlyNetCents = netCents / months;
      const calls = monthlyAllowance(plan, price, callLimits);
      // The most calls the plan can be metered for in one billing month: a 31-day month for a
      // per-day allowance, otherwise the monthly cap itself.
      const worstCalls = monthlyAllowance(plan, price, callLimits, MAX_DAYS_IN_MONTH);
      const perBasis = {};
      for (const [key, b] of Object.entries(bases)) {
        const monthlyCostUsd = calls == null ? null : calls * b.perCallUsd;
        const ratio = monthlyCostUsd == null ? null : (monthlyCostUsd === 0 ? Infinity : (monthlyNetCents / 100) / monthlyCostUsd);
        perBasis[key] = {
          monthlyCostUsd: monthlyCostUsd == null ? null : Number(monthlyCostUsd.toFixed(4)),
          ratio: ratio == null ? null : (Number.isFinite(ratio) ? Number(ratio.toFixed(2)) : null),
          // A zero cash cost has no finite ratio; say so instead of shipping a null that
          // reads like "unknown" (§10, §13).
          infinite: ratio === Infinity,
          verdict: calls == null ? 'UNKNOWN' : verdictFor(ratio),
        };
      }

      // The cheapest month a customer can buy: the intro month when a coupon exists, otherwise
      // the price itself. A discount that breaks the floor is a real finding, not a footnote.
      // An intro is one invoice, so it only applies to a monthly price; a yearly price that
      // carried an introAmount would be a one-month price divided by twelve — refused, not
      // silently understated, and the row says why.
      const introRaw = Number(price.introAmount) > 0 ? Number(price.introAmount) : null;
      const introCents = introRaw != null && months === 1 ? Math.min(introRaw, shelfCents) : null;
      const introIgnored = introRaw != null && introCents == null;
      const worstShelfCents = introCents != null ? Math.min(introCents, shelfCents) : shelfCents;
      const worstMonthlyNetCents = Math.max(0, worstShelfCents - CARD_FEE_CENTS) / months;
      const worstCatalogCost = worstCalls == null ? null : worstCalls * bases.catalog.perCallUsd;
      const worstRatio = worstCatalogCost == null || worstCatalogCost === 0 ? null : (worstMonthlyNetCents / 100) / worstCatalogCost;
      const worstMeasuredCost = worstCalls == null ? null : worstCalls * bases.measured.perCallUsd;
      const worstMeasuredRatio = worstMeasuredCost == null || worstMeasuredCost === 0 ? null : (worstMonthlyNetCents / 100) / worstMeasuredCost;
      const worstWhy = introIgnored
        ? 'introAmount on a yearly price is not a monthly price — ignored, not divided by 12'
        : introCents != null
          ? `intro month $${(introCents / 100).toFixed(2)}`
          : (worstCalls != null && calls != null && worstCalls !== calls ? `${MAX_DAYS_IN_MONTH}-day month, ${worstCalls} calls` : null);

      rows.push({
        plan: plan.id,
        planName: plan.name,
        price: price.id,
        cycle: price.billingCycle || 'monthly',
        group: plan.group || null,
        accountPlan: plan.accountPlan || null,
        shelfCents,
        feeCents: fee,
        netCents,
        monthlyNetCents: Number(monthlyNetCents.toFixed(2)),
        introCents,
        monthlyCalls: calls,
        bases: perBasis,
        worstMonth: {
          shelfCents: worstShelfCents,
          netCents: Math.max(0, worstShelfCents - CARD_FEE_CENTS),
          calls: worstCalls,
          introCents,
          why: worstWhy,
          ratio: worstRatio == null ? null : Number(worstRatio.toFixed(2)),
          verdict: worstRatio == null ? 'UNKNOWN' : verdictFor(worstRatio),
          measuredRatio: worstMeasuredRatio == null ? null : Number(worstMeasuredRatio.toFixed(2)),
          measuredVerdict: worstMeasuredRatio == null ? 'UNKNOWN' : verdictFor(worstMeasuredRatio),
          note: worstWhy,
        },
        verdict: perBasis.catalog.verdict,
        measuredVerdict: perBasis.measured.verdict,
        cashVerdict: perBasis.cash.verdict,
      });
    }
  }

  const paid = rows.filter((r) => r.shelfCents > 0);
  const freeRows = rows.filter((r) => r.shelfCents === 0);

  // A verdict of UNKNOWN means the plan has no allowance to audit (it is already listed in
  // `uncapped`). Counting it as "below floor" reports a missing cap as a thin margin — two
  // different problems, and one of them is not a price problem at all.
  const belowFloor = paid.filter((r) => r.verdict === 'THIN' || r.verdict === 'LOSS');
  const thinAtMeasured = paid.filter((r) => r.measuredVerdict === 'THIN');
  const belowMeasured = paid.filter((r) => r.measuredVerdict === 'LOSS');
  const worstMonthBelowFloor = paid.filter((r) => r.worstMonth.verdict === 'THIN' || r.worstMonth.verdict === 'LOSS');
  const introBelowFloor = worstMonthBelowFloor.filter((r) => r.worstMonth.introCents != null);
  const introLossAtMeasured = paid.filter((r) => r.worstMonth.measuredVerdict === 'LOSS');

  return {
    generatedAt: new Date().toISOString(),
    floorRatio: FLOOR_RATIO,
    cardFeeCents: CARD_FEE_CENTS,
    measured: {
      calls: Number(measured && measured.calls) || 0,
      avgInTok: Math.round(avgIn),
      avgOutTok: Math.round(avgOut),
      recordedCostUsd: Number(measured && measured.recordedCostUsd) || 0,
    },
    bases: Object.fromEntries(Object.entries(bases).map(([k, v]) => [k, { perCallUsd: v.perCallUsd, label: v.label }])),
    summary: {
      prices: rows.length,
      paidPrices: paid.length,
      freePrices: freeRows.length,
      profitAtCatalogBasis: paid.filter((r) => r.verdict === 'PROFIT').length,
      thinAtCatalogBasis: belowFloor.length,
      thinAtMeasuredBasis: thinAtMeasured.length,
      lossAtMeasuredBasis: belowMeasured.length,
      worstMonthBelowFloor: worstMonthBelowFloor.length,
      introBelowFloor: introBelowFloor.length,
      introLossAtMeasured: introLossAtMeasured.length,
      anyLoss: paid.some((r) => r.verdict === 'LOSS' || r.measuredVerdict === 'LOSS')
        || worstMonthBelowFloor.some((r) => r.worstMonth.verdict === 'LOSS')
        || introLossAtMeasured.length > 0,
      uncapped: rows.filter((r) => r.monthlyCalls == null).map((r) => r.price),
    },
    belowFloor: belowFloor.map(slimRow),
    belowMeasured: belowMeasured.map(slimRow),
    thinAtMeasured: thinAtMeasured.map(slimRow),
    worstMonthBelowFloor: worstMonthBelowFloor.map(slimRow),
    introBelowFloor: introBelowFloor.map(slimRow),
    introLossAtMeasured: introLossAtMeasured.map(slimRow),
    freeTier: freeRows.map((r) => ({
      plan: r.plan,
      price: r.price,
      monthlyCalls: r.monthlyCalls,
      catalogCostUsd: r.bases.catalog.monthlyCostUsd,
      note: 'free tier — an intentional acquisition cost, not a priced plan',
    })),
    rows: rows.map(slimRow),
  };
}

function slimRow(r) {
  return {
    plan: r.plan,
    planName: r.planName,
    price: r.price,
    cycle: r.cycle,
    group: r.group,
    accountPlan: r.accountPlan,
    shelfCents: r.shelfCents,
    feeCents: r.feeCents,
    netCents: r.netCents,
    monthlyNetCents: r.monthlyNetCents,
    introCents: r.introCents,
    monthlyCalls: r.monthlyCalls,
    bases: r.bases,
    worstMonth: r.worstMonth,
    verdict: r.verdict,
    measuredVerdict: r.measuredVerdict,
    cashVerdict: r.cashVerdict,
  };
}

module.exports = {
  auditCatalog,
  monthlyAllowance,
  listCostPerCall,
  verdictFor,
  CARD_FEE_CENTS,
  FLOOR_RATIO,
  BASES,
};
