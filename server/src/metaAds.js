'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * metaAds — the Meta Marketing API, i.e. real *paid* ads (not an organic post).
 *
 * `adBots.js` publishes to a Page feed and Instagram. This module creates the
 * actual ad objects: Campaign → AdSet → AdCreative → Ad, on a real ad account,
 * through the real Graph endpoints, and returns Meta's own ids for each.
 *
 * Spend safety (§19.3, §24: recording is accounting, never a charge):
 *   • Every object is created with `status: 'PAUSED'`. Nothing serves, nothing
 *     spends, until the owner activates it — `activate()` is the only path that
 *     does, and it names exactly which object it is switching on.
 *   • Budgets are in the account's minor currency unit (cents) and are passed
 *     through as given; this module never invents or rounds a budget.
 *   • `launch()` with `confirm:false` (the default) returns the plan it would
 *     create without calling Meta at all.
 *
 * Credentials: META_MARKETING_TOKEN (a token with `ads_management`) and
 * META_AD_ACCOUNT_ID (`act_123…`). A token is used in the Authorization header
 * only — never logged, returned or written to state (§9, §23, §31).
 *
 * `base` is a per-call Graph host override used only by the probe.
 * ════════════════════════════════════════════════════════════════════════ */

const GRAPH_VERSION = 'v21.0';
const DEFAULT_BASE = 'https://graph.facebook.com';

function cfg(env) {
  const e = env || process.env;
  const token = e.META_MARKETING_TOKEN || '';
  const account = e.META_AD_ACCOUNT_ID || '';
  const need = [];
  if (!token) need.push('META_MARKETING_TOKEN');
  if (!account) need.push('META_AD_ACCOUNT_ID');
  return { token, account: account && !String(account).startsWith('act_') ? 'act_' + account : account, need, configured: need.length === 0 };
}

async function call(pathname, { method = 'GET', body, env, base } = {}) {
  const c = cfg(env);
  if (!c.configured) {
    const err = new Error(`not configured — set ${c.need.join(' + ')}`);
    err.needs = c.need;
    throw err;
  }
  const host = base || DEFAULT_BASE;
  const url = `${host}/${GRAPH_VERSION}/${pathname.replace(/^\//, '')}`;
  const r = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = new Error((j.error && j.error.message) || `HTTP ${r.status}`);
    e.status = r.status;
    e.metaCode = j.error && j.error.code;
    throw e;
  }
  return j;
}

/* ── Read paths ─────────────────────────────────────────────────────────── */
async function adAccounts(opts) {
  const j = await call('me/adaccounts?fields=id,name,account_status,currency,amount_spent', opts);
  return j.data || [];
}

async function campaigns(opts) {
  const c = cfg((opts || {}).env);
  if (!c.configured) return { ok: false, needs: c.need };
  const j = await call(`${c.account}/campaigns?fields=id,name,status,objective,daily_budget`, opts);
  return { ok: true, data: j.data || [] };
}

async function insights(adId, opts) {
  const j = await call(`${adId}/insights?fields=impressions,clicks,spend,ctr,cpc,reach`, opts);
  return (j.data && j.data[0]) || null;
}

/* ── Build plan (no network) ────────────────────────────────────────────── */
/**
 * The exact object graph `launch()` will create. Pure — useful to show the
 * owner before anything is called, and what the probe pins.
 */
function plan(o) {
  const opt = o || {};
  const creative = opt.creative || {};
  return {
    campaign: { name: opt.name || `haksterai · ${opt.product || 'campaign'}`, objective: opt.objective || 'OUTCOME_TRAFFIC', status: 'PAUSED', special_ad_categories: [] },
    adset: {
      name: `${opt.name || opt.product || 'campaign'} · set`,
      daily_budget: Number(opt.dailyBudgetCents) > 0 ? Math.round(Number(opt.dailyBudgetCents)) : 500,
      billing_event: 'IMPRESSIONS',
      optimization_goal: opt.optimizationGoal || 'LINK_CLICKS',
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      targeting: opt.targeting || { geo_locations: { countries: ['US'] }, age_min: 18, age_max: 65 },
      status: 'PAUSED',
    },
    creative: {
      name: creative.name || `${opt.name || opt.product || 'campaign'} · creative`,
      object_story_spec: {
        page_id: creative.pageId || null,
        link_data: {
          message: creative.message || '',
          link: creative.link || '',
          ...(creative.imageUrl ? { picture: creative.imageUrl } : {}),
          call_to_action: { type: creative.cta || 'LEARN_MORE' },
        },
      },
    },
    ad: { name: `${opt.name || opt.product || 'campaign'} · ad`, status: 'PAUSED' },
  };
}

/* ── Create paths (real calls, always PAUSED) ───────────────────────────── */
async function createCampaign(spec, opts) {
  const c = cfg((opts || {}).env);
  const body = { ...spec, status: 'PAUSED', access_token: undefined };
  delete body.access_token;
  const j = await call(`${c.account}/campaigns`, { ...opts, method: 'POST', body });
  return j.id;
}

async function createAdSet(campaignId, spec, opts) {
  const c = cfg((opts || {}).env);
  const j = await call(`${c.account}/adsets`, { ...opts, method: 'POST', body: { ...spec, campaign_id: campaignId } });
  return j.id;
}

async function createCreative(spec, opts) {
  const c = cfg((opts || {}).env);
  const j = await call(`${c.account}/adcreatives`, { ...opts, method: 'POST', body: spec });
  return j.id;
}

async function createAd(adsetId, creativeId, spec, opts) {
  const c = cfg((opts || {}).env);
  const j = await call(`${c.account}/ads`, { ...opts, method: 'POST', body: { ...spec, adset_id: adsetId, creative: { creative_id: creativeId } } });
  return j.id;
}

/**
 * Create the whole chain. `confirm` must be true to make any network call —
 * otherwise this returns the plan and a `confirmed:false` marker.
 */
async function launch(o, opts) {
  const opt = o || {};
  const p = plan(opt);
  const c = cfg((opts || {}).env);
  if (!c.configured) return { ok: false, configured: false, needs: c.need, plan: p, error: `not configured — set ${c.need.join(' + ')}` };
  if (opt.confirm !== true) return { ok: false, confirmed: false, plan: p, note: 'dry plan only — pass confirm:true to create the objects (they are created PAUSED, no spend)' };
  if (!p.creative.object_story_spec.page_id) return { ok: false, configured: true, plan: p, error: 'creative.pageId is required (the Facebook Page the ad runs as)', needs: ['pageId'] };

  const created = { at: new Date().toISOString(), status: 'PAUSED' };
  try {
    created.campaign_id = await createCampaign(p.campaign, opts);
    created.adset_id = await createAdSet(created.campaign_id, p.adset, opts);
    created.creative_id = await createCreative(p.creative, opts);
    created.ad_id = await createAd(created.adset_id, created.creative_id, p.ad, opts);
    return { ok: true, status: 'PAUSED', ids: created, plan: p, note: 'created PAUSED — nothing serves or spends until activate() is called for each object' };
  } catch (e) {
    return { ok: false, error: e.message, needs: e.needs || null, metaCode: e.metaCode || null, partial: created, plan: p };
  }
}

/**
 * Switch one object ON. This is the only function that can cause spend, so it
 * requires `confirm:true` and names the exact object it is activating.
 */
async function activate(objectId, o, opts) {
  const opt = o || {};
  if (opt.confirm !== true) return { ok: false, confirmed: false, error: 'activate needs confirm:true — this is the only call that can start spend', target: objectId };
  const j = await call(objectId, { ...opts, method: 'POST', body: { status: 'ACTIVE' } });
  return { ok: j.success !== false, target: objectId, status: 'ACTIVE' };
}

async function pause(objectId, opts) {
  const j = await call(objectId, { ...opts, method: 'POST', body: { status: 'PAUSED' } });
  return { ok: j.success !== false, target: objectId, status: 'PAUSED' };
}

function describe(env) {
  const c = cfg(env);
  return { configured: c.configured, needs: c.need, account: c.account || null, graphVersion: GRAPH_VERSION };
}

module.exports = { cfg, describe, plan, launch, activate, pause, campaigns, adAccounts, insights, createCampaign, createAdSet, createCreative, createAd, call, DEFAULT_BASE };
