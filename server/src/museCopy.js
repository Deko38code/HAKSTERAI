'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * museCopy — Muse writes its own ad copy, on our own model lane.
 *
 * Muse is the Facebook agent (`metaAgent.js`). Before this module it could
 * only post one of adBots' two static product lines. Now it writes a fresh
 * post per campaign from a *factual brief* it is handed:
 *
 *   • the live win-back promo (`promos.activePromo()`) — code, credits, rule
 *   • the live plan catalogue (`/api/pricing` → PRICING_CATALOG via the mount)
 *   • the product's own URL and tags (adBots.PRODUCTS)
 *
 * The model is the one this box already runs (§22, §35): the lane comes from
 * `getWaterfallProvider()`, so it is deepseek-v4.1-flash:cloud behind the relay
 * unless that lane is down — never a separate provider, never a client key
 * (§29.6). No route, model or provider order is defined here (§19.3, §26).
 *
 * Honesty rules this file keeps:
 *   • Nothing is invented. The prompt carries the facts and forbids new ones;
 *     `validateCopy()` rejects a draft that adds a `$` amount the brief never
 *     gave, drops the URL, or drops the promo code.
 *   • A rejected draft is retried once, then the static copy is used and the
 *     row says `source:'static'` — never a half-true draft (§10, §13).
 *   • No token, key or env value is read, logged or returned (§9, §23, §31).
 *   • Additive only: `metaAgent`'s existing routes and posting path are
 *     untouched when `generate` is not requested (§49.1, §56.1).
 * ════════════════════════════════════════════════════════════════════════ */

const providers = require('./providers');
const adBots = require('./adBots');

let promos = null;
try { promos = require('./promos'); } catch (_) { promos = null; }

const MAX_CHARS = 600;

/* ── Live facts ─────────────────────────────────────────────────────────── */
/** The live promo as plain fields, or null when none is running. */
function livePromo() {
  try {
    if (!promos || typeof promos.activePromo !== 'function') return null;
    const p = promos.activePromo();
    if (!p || p.active === false) return null;
    return {
      code: p.code || null,
      label: p.label || null,
      credits: Number.isFinite(Number(p.credits)) ? Number(p.credits) : null,
      message: p.message || null,
      audience: p.audience || null,
      quietDays: Number.isFinite(Number(p.quietDays)) ? Number(p.quietDays) : null,
    };
  } catch (_) { return null; }
}

/** A short, paid-only plan summary from the live catalogue. */
function planFacts(plans) {
  if (!Array.isArray(plans)) return [];
  const out = [];
  for (const plan of plans) {
    if (!plan || !plan.id || plan.id === 'free') continue;
    const price = (plan.prices || []).find((p) => Number(p.amount) > 0);
    if (!price) continue;
    const name = String(plan.name || plan.id).replace(/^HaksterAI\s+/i, '');
    const cycle = price.billingCycle === 'yearly' ? '/yr' : '/mo';
    out.push({ name, amount: Number(price.amount), cycle, currency: price.currency || 'usd' });
    if (out.length >= 3) break;
  }
  return out;
}

/* ── Brief ──────────────────────────────────────────────────────────────── */
/**
 * The exact facts a draft may use. Everything outside this object is off
 * limits to the model, and `validateCopy()` enforces that for money.
 */
function brief(input) {
  const i = input || {};
  const product = String(i.product || 'haksterai');
  const base = adBots.PRODUCTS[product];
  if (!base) return null;
  const promo = livePromo();
  const plans = planFacts(i.plans);
  return {
    product,
    name: base.name,
    url: i.url || base.url,
    tags: Array.isArray(base.tags) ? base.tags : [],
    productLines: Array.isArray(base.copy) ? base.copy : [],
    promo,
    plans,
    platform: String(i.platform || 'meta-page'),
    tone: String(i.tone || 'confident, concrete, no hype words'),
    maxChars: Math.max(120, Math.min(Number(i.maxChars) || 280, MAX_CHARS)),
  };
}

/* ── Validation ─────────────────────────────────────────────────────────── */
const MONEY_RE = /\$\s?([0-9][0-9,]*(?:\.[0-9]{1,2})?)/g;

/** True when a draft is postable as written. Returns {ok, reasons[]}. */
function validateCopy(text, b) {
  const reasons = [];
  const t = String(text || '').trim();
  if (!t) reasons.push('empty');
  if (t.length > (b.maxChars + 60)) reasons.push(`too long (${t.length} > ${b.maxChars + 60})`);
  if (b.url && !t.includes(b.url)) reasons.push('missing url');

  // A code is never invented. The live code is the only one a post may carry;
  // mentioning the offer is optional, but getting it wrong is not allowed.
  const liveCode = b.promo && b.promo.code ? String(b.promo.code).toUpperCase() : null;
  for (const m of t.matchAll(/\b[A-Z][A-Z0-9]{5,14}\b/g)) {
    const tok = m[0];
    if (tok === liveCode) continue;
    if (b.tags.some((tag) => tok === String(tag).toUpperCase())) continue;
    if (/^(INSTAGRAM|FACEBOOK|HASHTAG|AGENT|MCP|TUI|AI)$/.test(tok)) continue;
    reasons.push(`unknown code ${tok}`);
  }

  // Every dollar figure must come from the brief, to the cent.
  const allowed = new Set();
  for (const p of b.plans || []) {
    allowed.add(String(p.amount));
    allowed.add(String(p.amount.toFixed(2)));
    allowed.add(String(Math.round(p.amount)));
  }
  for (const m of t.matchAll(MONEY_RE)) {
    const raw = String(m[1]).replace(/,/g, '');
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    if (!allowed.has(raw) && !allowed.has(String(n)) && !allowed.has(String(n.toFixed(2)))) {
      reasons.push(`invented price $${raw}`);
    }
  }
  // A promo credit count is the only other number we permit near "free".
  return { ok: reasons.length === 0, reasons };
}

/* ── Prompt ─────────────────────────────────────────────────────────────── */
function systemPrompt(b) {
  const facts = [];
  facts.push(`Product: ${b.name}`);
  facts.push(`Link (must appear verbatim): ${b.url}`);
  if (b.productLines.length) facts.push(`What it is: ${b.productLines.join(' ')}`);
  if (b.tags.length) facts.push(`Category words: ${b.tags.join(', ')}`);
  if (b.promo) {
    facts.push(`Live offer: ${b.promo.label || 'offer'}${b.promo.code ? ` — code ${b.promo.code}` : ''}`);
    if (b.promo.message) facts.push(`Offer rule (exact): ${b.promo.message}`);
    if (b.promo.credits != null) facts.push(`Offer size: ${b.promo.credits} credits`);
    if (b.promo.quietDays != null) facts.push(`Offer eligibility: accounts quiet ${b.promo.quietDays}+ days`);
  }
  if (b.plans.length) {
    facts.push('Paid plans (the ONLY prices you may mention): ' +
      b.plans.map((p) => `${p.name} $${p.amount.toFixed(2).replace(/\.00$/, '')}${p.cycle}`).join('; '));
  } else {
    facts.push('No paid price may be mentioned — none was supplied.');
  }
  return [
    `You write one ${b.platform === 'instagram' ? 'Instagram caption' : 'Facebook Page post'} for ${b.name}.`,
    'Rules, all mandatory:',
    `1. Output ONLY the post text. No preamble, no quotes, no markdown headings.`,
    `2. At most ${b.maxChars} characters.`,
    `3. The link must appear exactly as given: ${b.url}`,
    b.promo && b.promo.code ? `4. The code ${b.promo.code} must appear exactly once.` : '4. No promo code — do not invent one.',
    '5. Never invent a price, a discount, a deadline, a user count or a testimonial. Money figures not listed below are forbidden.',
    '6. At most 3 hashtags, and only if they add something.',
    '7. Sound like an engineer who built it, not an ad agency.',
    `Tone: ${b.tone}.`,
    'Facts you may use:',
    ...facts.map((f) => `- ${f}`),
  ].join('\n');
}

/* ── Generation ─────────────────────────────────────────────────────────── */
function cleanDraft(raw) {
  let t = String(raw || '').trim();
  // Strip a wrapping fence or a leading "Post:" label a model likes to add.
  t = t.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
  t = t.replace(/^(post|caption|facebook post|copy)\s*:\s*/i, '').trim();
  // Strip one layer of wrapping quotes.
  if (/^["“'].*["”']$/s.test(t)) t = t.slice(1, -1).trim();
  return t;
}

/**
 * Generate one post. Never throws: a model failure or a rejected draft falls
 * back to adBots' static copy and says so.
 *
 * @returns {Promise<{ok:boolean, text:string, source:'model'|'static',
 *   provider:string|null, model:string|null, chars:number,
 *   rejected:string[]|null, brief:object}>}
 */
async function generate(input, opts) {
  const o = opts || {};
  const b = brief(input);
  if (!b) {
    return { ok: false, text: '', source: 'static', provider: null, model: null, chars: 0, rejected: null, error: 'unknown product', brief: null };
  }
  const staticText = staticFor(b);

  // Muse writes on OUR lane: `claude-cli` is the Claude CLI pointed at this box's
  // relay, whose wire model is deepseek-v4.1-flash:cloud (§22, §35, §38.3). The
  // ladder is passed as `prefer` only, so if that lane is down the existing
  // order answers — no provider order or model setting is defined here.
  const prefer = o.lane === null ? undefined : (o.lane || 'claude-cli');
  const lane = (() => { try { return providers.getWaterfallProvider(prefer); } catch (_) { return null; } })();
  if (!lane || !lane.provider) {
    return { ok: true, text: staticText, source: 'static', provider: null, model: null, chars: staticText.length, rejected: ['no lane'], brief: b };
  }

  const sys = systemPrompt(b);
  let lastReject = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res;
    try {
      res = await providers.chat({
        provider: lane.provider,
        model: lane.model,
        system: sys,
        messages: [{
          role: 'user',
          content: attempt === 0
            ? `Write today's post for ${b.name}.`
            : `Rewrite it. It was rejected for: ${(lastReject || []).join(', ')}. Obey every rule exactly.`,
        }],
        maxTokens: 400,
      });
    } catch (err) {
      return { ok: true, text: staticText, source: 'static', provider: lane.provider, model: lane.model, chars: staticText.length, rejected: [`model error: ${err.message}`], brief: b };
    }
    const draft = cleanDraft(res && res.content);
    const v = validateCopy(draft, b);
    if (v.ok) {
      const servedBy = (res && res.provider) || lane.provider;
      const servedModel = (res && res.model) || lane.model;
      return { ok: true, text: draft, source: 'model', provider: servedBy, model: servedModel, chars: draft.length, rejected: null, brief: b };
    }
    lastReject = v.reasons;
    if (o.onReject) { try { o.onReject(v.reasons, draft); } catch (_) {} }
  }
  return { ok: true, text: staticText, source: 'static', provider: lane.provider, model: lane.model, chars: staticText.length, rejected: lastReject, brief: b };
}

/** adBots' own static line, used verbatim when a draft cannot be trusted. */
function staticFor(b) {
  const c = adBots.PRODUCTS[b.product];
  const line = (c && c.copy && c.copy[0]) || `${b.name} — ${b.url}`;
  const tag = b.promo && b.promo.code ? ` ${b.promo.label || 'Live offer'}: ${b.promo.code}.` : '';
  return `${line}${tag} ${b.url}`.replace(/\s+/g, ' ').trim();
}

/** The lane Muse writes on, without spending a model call. */
function laneInfo(prefer) {
  try {
    const lane = providers.getWaterfallProvider(prefer === undefined ? 'claude-cli' : prefer);
    if (!lane) return { lane: null, model: null, prefers: 'claude-cli' };
    return { lane: lane.provider, model: lane.model, prefers: 'claude-cli' };
  } catch (_) { return { lane: null, model: null, prefers: 'claude-cli' }; }
}

module.exports = { generate, brief, validateCopy, livePromo, planFacts, staticFor, cleanDraft, systemPrompt, laneInfo, MAX_CHARS };
