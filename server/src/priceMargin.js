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

// The $0.45 card-processing fee the catalog was sized on (see index.js pricing notes).
const CARD_FEE_CENTS = 45;
// The real processor takes a percentage, so the flat fee is only right at one price: 2.9 % + 30c
// equals 45c at $5.17. Below that the flat fee is stricter than reality; above it the processor's
// fee is larger and the flat one understates cost. Both are reported, so a price can never look
// profitable only because the gentler assumption was the one used (§10, §13, §50.1).
const PROCESSOR_PCT = 0.029;
const PROCESSOR_FIXED_CENTS = 30;

function processorFeeCents(shelfCents) {
  const c = Math.round(Number(shelfCents) || 0);
  if (c <= 0) return 0;
  return Math.round(c * PROCESSOR_PCT + PROCESSOR_FIXED_CENTS);
}
// Policy floor: revenue net of the card fee must be at least 5x the serving cost.
const FLOOR_RATIO = 5;
// List price of the cheapest paid lane, per million tokens (DeepSeek cloud list).
const LIST_IN_USD_PER_MTOK = 0.28;
const LIST_OUT_USD_PER_MTOK = 0.42;
// The call size the catalog's $0.00208 basis was measured at.
const CATALOG_CALL = { inTok: 6643, outTok: 523 };
// A per-day allowance plan is annualised at the same 30.4 days the catalog note used.
const DAYS_PER_MONTH = 30.4;
// The worst case a per-day allowance can be charged for. A 31-day billing period spans 32 UTC
// dates when it starts just before midnight, and the daily counter resets at each midnight, so the
// ceiling is 32 windows — not the 30.4-day average. Using the average would hide a price sitting on
// the floor (Try Me Now: 1,520 calls at 5.06:1 becomes 1,600 at 4.81:1, below it).
const MAX_DAYS_IN_MONTH = 32;
// A monthly recurring plan's call counter resets on the 1st of each UTC month (reserveUsage →
// nextUtcMonthStartSec), while checkout starts it at zero. A ~30-day billing period always crosses
// one month boundary, so a single paid month can carry TWO full allowances. Reported as its own
// reading, never folded into the single-allowance worst month, so neither hides the other.
const CALENDAR_RESET_MULTIPLIER = 2;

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

/**
 * What the checkout webhook actually writes onto an account, so the audit can report the allowance
 * that is enforced beside the allowance the card states.
 *
 * It mirrors index.js's checkout handler, which derives the seat override from the PLAN
 * (`plan?.fixedSeats`). Each team PLAN now carries its seat count as well as its price, so the
 * override the webhook writes is exactly the seats the card sells (team_3 -> 3,000) and this
 * enforced figure matches the stated one. A plan with no seat count still falls back to its
 * `accountPlan` cap, which the audit reports per row rather than copying silently
 * (§10, §13, §50.1) — and the probe pins both readings.
 *
 * A per-day plan returns null: its cap is a daily limit, not a monthly allowance, so the two
 * numbers are not comparable and must not be reported as a mismatch.
 */
function enforcedAllowance(plan, price, callLimits) {
  if (!plan || typeof plan !== 'object') return null;
  const seats = Math.round(Number(plan.fixedSeats) || 0);
  if (seats > 0) return seats * (Math.round(Number(plan.seatsIncluded) || 0) || 1000);
  const perDay = Number(price && price.callsPerDay);
  if (Number.isFinite(perDay) && perDay > 0) return null;
  const ids = [String(plan.accountPlan || '').toLowerCase(), String(plan.id || '').toLowerCase()];
  for (const id of ids) {
    if (id && Object.prototype.hasOwnProperty.call(callLimits, id)) return callLimits[id];
  }
  return null;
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
      // The most calls the plan can be metered for in one billing month: a 32-midnight window for a
      // per-day allowance, otherwise the monthly cap itself.
      const worstCalls = monthlyAllowance(plan, price, callLimits, MAX_DAYS_IN_MONTH);
      // What the webhook enforces, which is not always what the card states (see enforcedAllowance).
      const enforcedCalls = enforcedAllowance(plan, price, callLimits);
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

      // The allowance the webhook actually enforces, priced at the same two list bases. A team card
      // that states 3,000 calls but leaves the account on enterprise's 9,000-call cap is measured
      // here at 9,000 — the number a customer can really use (§13, §50.1).
      const enforcedCatalogCost = enforcedCalls == null ? null : enforcedCalls * bases.catalog.perCallUsd;
      const enforcedRatio = enforcedCatalogCost == null || enforcedCatalogCost === 0 ? null : (monthlyNetCents / 100) / enforcedCatalogCost;
      const enforcedMeasuredCost = enforcedCalls == null ? null : enforcedCalls * bases.measured.perCallUsd;
      const enforcedMeasuredRatio = enforcedMeasuredCost == null || enforcedMeasuredCost === 0 ? null : (monthlyNetCents / 100) / enforcedMeasuredCost;

      // The calendar-reset month: the cheapest month's money against TWO allowances, because one
      // paid month crosses a month boundary and collects both. A per-day plan already resets daily
      // (modelled by worstCalls) and a one-time pack is a credit, so only a monthly counter doubles.
      const monthlyCounter = String(price.billingCycle || '').toLowerCase() === 'monthly'
        && !(Number(price.callsPerDay) > 0);
      const doubleCalls = calls == null ? null : (monthlyCounter ? calls * CALENDAR_RESET_MULTIPLIER : calls);
      const doubleCatalogCost = doubleCalls == null ? null : doubleCalls * bases.catalog.perCallUsd;
      const doubleRatio = doubleCatalogCost == null || doubleCatalogCost === 0 ? null : (worstMonthlyNetCents / 100) / doubleCatalogCost;
      const doubleMeasuredCost = doubleCalls == null ? null : doubleCalls * bases.measured.perCallUsd;
      const doubleMeasuredRatio = doubleMeasuredCost == null || doubleMeasuredCost === 0 ? null : (worstMonthlyNetCents / 100) / doubleMeasuredCost;
      // The same reading at the processor's real fee: same allowance and same list-price cost —
      // only the fee changes, so the two readings are directly comparable.
      const processorFee = processorFeeCents(shelfCents);
      const processorMonthlyNetCents = Math.max(0, shelfCents - processorFee) / months;
      const processorCostUsd = calls == null ? null : calls * bases.catalog.perCallUsd;
      const processorRatio = processorCostUsd == null || processorCostUsd === 0 ? null : (processorMonthlyNetCents / 100) / processorCostUsd;
      const worstProcessorFee = processorFeeCents(worstShelfCents);
      const worstProcessorMonthlyNetCents = Math.max(0, worstShelfCents - worstProcessorFee) / months;
      const worstProcessorRatio = worstCatalogCost == null || worstCatalogCost === 0 ? null : (worstProcessorMonthlyNetCents / 100) / worstCatalogCost;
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
        // The real processor fee, reported beside the catalog's flat-fee arithmetic instead of
        // replacing it: the catalog prices were sized on 45c, so the two readings answer two
        // different questions and neither is allowed to hide the other (§10, §13, §50.1).
        processor: {
          feeCents: processorFee,
          netCents: Math.max(0, shelfCents - processorFee),
          monthlyNetCents: Number(processorMonthlyNetCents.toFixed(2)),
          costUsd: processorCostUsd == null ? null : Number(processorCostUsd.toFixed(4)),
          ratio: processorRatio == null ? null : Number(processorRatio.toFixed(2)),
          verdict: calls == null ? 'UNKNOWN' : verdictFor(processorRatio),
          worst: {
            shelfCents: worstShelfCents,
            feeCents: worstProcessorFee,
            monthlyNetCents: Number(worstProcessorMonthlyNetCents.toFixed(2)),
            ratio: worstProcessorRatio == null ? null : Number(worstProcessorRatio.toFixed(2)),
            verdict: worstCalls == null ? 'UNKNOWN' : verdictFor(worstProcessorRatio),
          },
        },
        // The allowance the card states vs the allowance the webhook enforces. A mismatch is
        // reported, never resolved here: changing what a customer can use is the owner's call.
        enforced: {
          calls: enforcedCalls,
          catalogRatio: enforcedRatio == null ? null : Number(enforcedRatio.toFixed(2)),
          catalogVerdict: enforcedCalls == null ? 'UNKNOWN' : verdictFor(enforcedRatio),
          measuredRatio: enforcedMeasuredRatio == null ? null : Number(enforcedMeasuredRatio.toFixed(2)),
          measuredVerdict: enforcedCalls == null ? 'UNKNOWN' : verdictFor(enforcedMeasuredRatio),
        },
        allowanceMismatch: calls != null && enforcedCalls != null && calls !== enforcedCalls,
        // Two allowances in one paid month, priced at the cheapest month's money.
        calendarReset: {
          applies: monthlyCounter,
          calls: doubleCalls,
          netCents: Number(worstMonthlyNetCents.toFixed(2)),
          catalogRatio: doubleRatio == null ? null : Number(doubleRatio.toFixed(2)),
          catalogVerdict: doubleCalls == null ? 'UNKNOWN' : verdictFor(doubleRatio),
          measuredRatio: doubleMeasuredRatio == null ? null : Number(doubleMeasuredRatio.toFixed(2)),
          measuredVerdict: doubleCalls == null ? 'UNKNOWN' : verdictFor(doubleMeasuredRatio),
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
    // The published processor rate and the price at which it equals the flat fee. Above this
    // price the flat fee understates cost; below it, it overstates. Reported so the two readings
    // can be compared by the owner instead of being collapsed into one number.
    processorFee: {
      pct: PROCESSOR_PCT,
      fixedCents: PROCESSOR_FIXED_CENTS,
      equalAtCents: Math.round((CARD_FEE_CENTS - PROCESSOR_FIXED_CENTS) / PROCESSOR_PCT),
    },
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
      // The same count at the processor's real fee — the reading the flat-45c convention cannot
      // show. Both are reported so neither is allowed to stand in for the other (§10, §13).
      profitAtProcessorFee: paid.filter((r) => r.processor.verdict === 'PROFIT').length,
      belowFloorAtProcessorFee: paid.filter((r) => r.processor.verdict === 'THIN' || r.processor.verdict === 'LOSS').length,
      lossAtProcessorFee: paid.filter((r) => r.processor.verdict === 'LOSS').length,
      thinAtCatalogBasis: belowFloor.length,
      thinAtMeasuredBasis: thinAtMeasured.length,
      lossAtMeasuredBasis: belowMeasured.length,
      worstMonthBelowFloor: worstMonthBelowFloor.length,
      introBelowFloor: introBelowFloor.length,
      introLossAtMeasured: introLossAtMeasured.length,
      // Whether any price ever costs more than it takes in at OUR CASH COST ($0/token on the quota
      // lanes). This is the only "loses money" that is a real cash loss; every other LOSS reading
      // is a list-price stress test and is labelled as such on the card (§10, §13, §26.2).
      cashLoss: paid.filter((r) => r.cashVerdict === 'LOSS').length,
      // The allowance the card states and the allowance the webhook enforces disagree — a customer
      // can use a different number of calls than they were sold. Reported, never auto-fixed.
      allowanceMismatches: paid.filter((r) => r.allowanceMismatch).length,
      // Two allowances inside one paid month (the calendar reset). Counted at the catalog basis and
      // at this box's measured call size, because the measured one is where an intro can go under.
      calendarResetBelowFloor: paid.filter((r) => r.calendarReset.catalogVerdict === 'THIN' || r.calendarReset.catalogVerdict === 'LOSS').length,
      calendarResetLossAtCatalog: paid.filter((r) => r.calendarReset.catalogVerdict === 'LOSS').length,
      calendarResetLossAtMeasured: paid.filter((r) => r.calendarReset.measuredVerdict === 'LOSS').length,
      anyLoss: paid.some((r) => r.verdict === 'LOSS' || r.measuredVerdict === 'LOSS')
        || paid.some((r) => r.processor.verdict === 'LOSS' || r.processor.worst.verdict === 'LOSS')
        || paid.some((r) => r.enforced.catalogVerdict === 'LOSS' || r.enforced.measuredVerdict === 'LOSS')
        || paid.some((r) => r.calendarReset.catalogVerdict === 'LOSS' || r.calendarReset.measuredVerdict === 'LOSS')
        || worstMonthBelowFloor.some((r) => r.worstMonth.verdict === 'LOSS')
        || introLossAtMeasured.length > 0,
      uncapped: rows.filter((r) => r.monthlyCalls == null).map((r) => r.price),
    },
    belowFloor: belowFloor.map(slimRow),
    belowMeasured: belowMeasured.map(slimRow),
    thinAtMeasured: thinAtMeasured.map(slimRow),
    worstMonthBelowFloor: worstMonthBelowFloor.map(slimRow),
    // The processor-fee reading, listed separately so a price that clears the floor only under
    // the flat-fee convention is named rather than counted as green.
    processorBelowFloor: paid.filter((r) => r.processor.verdict === 'THIN' || r.processor.verdict === 'LOSS').map(slimRow),
    processorLoss: paid.filter((r) => r.processor.verdict === 'LOSS').map(slimRow),
    // The allowance the card states does not match the allowance the webhook enforces.
    allowanceMismatch: paid.filter((r) => r.allowanceMismatch).map(slimRow),
    // One paid month carrying two allowances (the calendar reset), listed where it falls below the
    // floor or its cost so the owner can see exactly which price and how far.
    calendarResetBelowFloorRows: paid
      .filter((r) => r.calendarReset.catalogVerdict === 'THIN' || r.calendarReset.catalogVerdict === 'LOSS')
      .map(slimRow),
    calendarResetLoss: paid
      .filter((r) => r.calendarReset.catalogVerdict === 'LOSS' || r.calendarReset.measuredVerdict === 'LOSS')
      .map(slimRow),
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
    processor: r.processor,
    enforced: r.enforced,
    allowanceMismatch: r.allowanceMismatch,
    calendarReset: r.calendarReset,
    verdict: r.verdict,
    measuredVerdict: r.measuredVerdict,
    cashVerdict: r.cashVerdict,
  };
}

module.exports = {
  auditCatalog,
  monthlyAllowance,
  enforcedAllowance,
  listCostPerCall,
  verdictFor,
  processorFeeCents,
  CARD_FEE_CENTS,
  FLOOR_RATIO,
  PROCESSOR_PCT,
  PROCESSOR_FIXED_CENTS,
  BASES,
};
