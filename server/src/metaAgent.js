'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * metaAgent — the meta agent that runs one campaign across every platform.
 *
 * It merges three sets of real posting paths behind one call:
 *   • adBots.js         telegram · meta-page (Facebook Page) · instagram
 *   • socialPlatforms   x · linkedin · threads · mastodon · discord ·
 *                       reddit · pinterest · tiktok · youtube
 *   • metaAds.js        Meta Marketing API — the *paid* ad chain
 *
 * One run = one creative, fanned out. Every platform's own id is recorded in
 * one append-only ledger (`data/meta-agent-log.jsonl`) under a single run id,
 * so a campaign can be traced platform by platform (§13, §40.2).
 *
 * Honesty rules this file keeps:
 *   • Posting requires `approved:true`; without it the run returns the plan.
 *   • A platform with no credential is reported `configured:false` with the
 *     exact env names it needs — never a fake success (§10, §13, §50.1).
 *   • Paid ads are created PAUSED and always say so. This module never
 *     activates an ad on its own (§19.3, §24: record, never charge).
 *   • Tokens are never logged, returned or written to state (§9, §23, §31).
 *
 * Additive only: adBots' own routes and state are untouched (§49.1, §56.1).
 * ════════════════════════════════════════════════════════════════════════ */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const adBots = require('./adBots');
const social = require('./socialPlatforms');
const metaAds = require('./metaAds');
const museCopy = require('./museCopy');

// Overridable only so a probe can run against a throwaway dir; production
// always resolves to server/data.
const DATA_DIR = process.env.HAKSTER_META_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'meta-agent.json');
const LEDGER_FILE = path.join(DATA_DIR, 'meta-agent-log.jsonl');

const ADBOTS_PLATFORMS = ['telegram', 'meta-page', 'instagram'];
const ALL_PLATFORMS = [...ADBOTS_PLATFORMS, ...social.keys()];

/* ── Small IO ───────────────────────────────────────────────────────────── */
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {} }

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (!s || typeof s !== 'object') return defaultState();
    return {
      posted: Array.isArray(s.posted) ? s.posted : [],
      runs: Number(s.runs) || 0,
      lastRunAt: s.lastRunAt || null,
      lastRunId: s.lastRunId || null,
      lastError: s.lastError || null,
    };
  } catch (_) { return defaultState(); }
}
function defaultState() { return { posted: [], runs: 0, lastRunAt: null, lastRunId: null, lastError: null }; }
function writeState(s) {
  ensureDir();
  const tmp = STATE_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
function appendLedger(row) {
  ensureDir();
  try { fs.appendFileSync(LEDGER_FILE, JSON.stringify(row) + '\n'); return true; } catch (_) { return false; }
}
function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32); }
function runId() {
  const t = Date.now().toString(36);
  const r = crypto.randomBytes(3).toString('hex');
  return '#' + (t.slice(-4) + r).slice(0, 6);
}

/* ── Creative ───────────────────────────────────────────────────────────── */
/** The creative a run will use — adBots' product copy, or explicit text. */
function creative(input) {
  const i = input || {};
  // Muse's own draft: the text already carries the link and its hashtags, so it
  // is posted as written (never re-wrapped — that would duplicate both).
  if (i.text && i.composed === true) {
    const base = (i.product && adBots.PRODUCTS[i.product]) || null;
    return {
      product: i.productName || (base && base.name) || i.product || 'custom',
      url: i.url || (base && base.url) || '',
      text: String(i.text),
      tags: [],
      composed: true,
    };
  }
  if (i.product) {
    const c = adBots.creativeFor(i.product);
    if (!c) return null;
    if (i.url) c.url = i.url;
    return c;
  }
  if (i.text) return { product: i.productName || 'custom', url: i.url || '', text: String(i.text), tags: Array.isArray(i.tags) ? i.tags : [] };
  return null;
}

/* ── Platform matrix ────────────────────────────────────────────────────── */
function platforms(env) {
  const e = env || process.env;
  const ad = adBots.status();
  const rows = [];
  for (const p of ADBOTS_PLATFORMS) {
    const r = ad.platforms[p] || {};
    rows.push({ key: p, label: p === 'meta-page' ? 'Facebook Page' : p, media: p === 'instagram' ? 'image' : 'text', public: r.public !== false, configured: Boolean(r.configured), needs: r.needs || [], source: 'adBots' });
  }
  for (const r of social.describe(e)) rows.push({ ...r, source: 'socialPlatforms' });
  return rows;
}

function laneInfo() { try { return museCopy.laneInfo(); } catch (_) { return { lane: null, model: null }; } }

function status(env) {
  const s = readState();
  const rows = platforms(env);
  return {
    enabled: true,
    platforms: rows,
    configured: rows.filter((r) => r.configured).map((r) => r.key),
    ads: metaAds.describe(env),
    copy: laneInfo(),
    products: Object.keys(adBots.PRODUCTS),
    runs: s.runs,
    lastRunAt: s.lastRunAt,
    lastRunId: s.lastRunId,
    lastError: s.lastError,
    recent: s.posted.slice(0, 10),
  };
}

async function verifyAll(opts) {
  const o = opts || {};
  const e = o.env || process.env;
  const out = [];
  // adBots' own verifier (real reads).
  const adState = (() => { try { return adBots.status(); } catch (_) { return { platforms: {} }; } })();
  for (const p of ADBOTS_PLATFORMS) {
    try { out.push({ key: p, ...(await adBots.verify(p, { platforms: {} })), source: 'adBots' }); }
    catch (err) { out.push({ key: p, configured: Boolean((adState.platforms[p] || {}).configured), ok: false, error: err.message, source: 'adBots' }); }
  }
  for (const r of await social.verifyAll(e, o.base)) out.push({ ...r, source: 'socialPlatforms' });
  return out;
}

/* ── Single-platform post ────────────────────────────────────────────────── */
async function postOne(platform, input, opts) {
  const o = opts || {};
  const e = o.env || process.env;
  const c = creative(input);
  if (!c) return { platform, ok: false, error: 'need a product or text' };
  const rendered = adBots.renderAd(c);
  const sig = sha(`${platform}|${c.url}|${c.text}`);

  const state = readState();
  if (!o.force && state.posted.some((p) => p.sig === sig && p.platform === platform)) {
    const dup = state.posted.find((p) => p.sig === sig && p.platform === platform);
    return { platform, ok: false, duplicate: true, error: `already posted to ${platform} at ${dup.at} (id ${dup.id}); pass force:true to re-post` };
  }

  let res;
  if (ADBOTS_PLATFORMS.includes(platform)) {
    res = await adBots.post({ platform, text: c.text, url: c.url, imageUrl: o.imageUrl, productName: c.product, tags: c.tags, composed: c.composed === true, approved: true, force: o.force === true });
  } else {
    res = await social.post(platform, { text: c.text, url: c.url, imageUrl: o.imageUrl, videoUrl: o.videoUrl, env: e, base: o.base });
  }

  const row = { at: new Date().toISOString(), platform, ok: Boolean(res && res.ok), id: (res && res.id) || null, url: (res && res.url) || null, error: (res && res.error) || null, needs: (res && res.needs) || null };
  if (row.ok) {
    const cur = readState();
    cur.posted = [{ sig, platform, id: row.id, at: row.at, product: c.product, url: c.url }, ...cur.posted].slice(0, 300);
    writeState(cur);
  }
  return { ...row, text: rendered };
}

/* ── Campaign: one creative, every platform ──────────────────────────────── */
/**
 * @param {object} input
 *   product | text, url, imageUrl, videoUrl
 *   platforms   array (default: every configured platform)
 *   approved    must be true to actually post
 *   force       allow a repeat of an already-posted creative
 *   ads         { confirm:true, dailyBudgetCents, targeting, … } to also create
 *               the Meta paid-ad chain (created PAUSED)
 */
async function runCampaign(input, opts) {
  const i = { ...(input || {}) };
  const o = opts || {};
  const e = o.env || process.env;
  // Muse writes its own copy first, on our own lane, from the live facts —
  // then the same creative fans out to every platform. `generate` is opt-in, so
  // the existing static-copy path is untouched when it is absent (§49.1).
  let copyMeta = null;
  if (i.generate === true && !i.text) {
    const product = i.product || 'haksterai';
    const base = adBots.PRODUCTS[product] || {};
    const gen = await museCopy.generate({
      product,
      platform: (Array.isArray(i.platforms) && i.platforms[0]) || 'meta-page',
      tone: i.tone,
      maxChars: i.maxChars,
      plans: typeof o.catalog === 'function' ? o.catalog() : null,
    }, { lane: i.lane });
    copyMeta = { source: gen.source, lane: gen.provider, model: gen.model, chars: gen.chars, rejected: gen.rejected || null };
    i.text = gen.text;
    i.composed = true;
    i.productName = i.productName || base.name || product;
    i.url = i.url || base.url || '';
  }
  const c = creative(i);
  if (!c) return { ok: false, error: 'need {product} or {text}' };

  const rows = platforms(e);
  const wanted = Array.isArray(i.platforms) && i.platforms.length
    ? i.platforms.filter((p) => ALL_PLATFORMS.includes(p))
    : rows.filter((r) => r.configured).map((r) => r.key);
  const unknown = Array.isArray(i.platforms) ? i.platforms.filter((p) => !ALL_PLATFORMS.includes(p)) : [];

  if (i.approved !== true) {
    return {
      ok: false,
      approved: false,
      note: 'plan only — pass approved:true to post (each platform is a public, outward-facing action)',
      copy: copyMeta,
      creative: { product: c.product, url: c.url, text: c.text, rendered: adBots.renderAd(c) },
      wouldPost: wanted.map((p) => ({ platform: p, configured: (rows.find((r) => r.key === p) || {}).configured, needs: (rows.find((r) => r.key === p) || {}).needs || [] })),
      unknown,
    };
  }

  if (!wanted.length) {
    return { ok: false, error: 'no platform is configured', platforms: rows.filter((r) => !r.configured).map((r) => ({ key: r.key, needs: r.needs })) };
  }

  const id = runId();
  const results = [];
  for (const p of wanted) {
    // Sequential on purpose: a campaign run is a handful of posts, and serial
    // keeps each platform's rate limit and error readable.
    let r;
    try { r = await postOne(p, { ...i, text: c.text, url: c.url, productName: c.product, tags: c.tags }, o); }
    catch (err) { r = { platform: p, ok: false, error: err.message }; }
    results.push({ platform: p, ok: Boolean(r.ok), id: r.id || null, url: r.url || null, error: r.error || null, needs: r.needs || null, duplicate: Boolean(r.duplicate) });
  }

  let ads = null;
  if (i.ads && typeof i.ads === 'object') {
    ads = await metaAds.launch({
      product: c.product,
      name: i.ads.name,
      objective: i.ads.objective,
      dailyBudgetCents: i.ads.dailyBudgetCents,
      targeting: i.ads.targeting,
      creative: { message: adBots.renderAd(c), link: c.url, imageUrl: i.imageUrl, pageId: i.ads.pageId || (e.META_PAGE_ID || e.FB_PAGE_ID || null) },
      confirm: i.ads.confirm === true,
    }, { env: e, base: o.adsBase });
  }

  const posted = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const at = new Date().toISOString();
  const row = {
    runId: id,
    at,
    product: c.product,
    url: c.url,
    text: adBots.renderAd(c),
    requested: wanted,
    copy: copyMeta,
    posted: posted.map((r) => ({ platform: r.platform, id: r.id, url: r.url })),
    failed: failed.map((r) => ({ platform: r.platform, error: r.error, needs: r.needs, duplicate: r.duplicate })),
    ads: ads ? { ok: Boolean(ads.ok), status: ads.status || null, ids: ads.ids || null, error: ads.error || null } : null,
  };
  appendLedger(row);

  const cur = readState();
  cur.runs = (cur.runs || 0) + 1;
  cur.lastRunAt = at;
  cur.lastRunId = id;
  cur.lastError = failed.length ? failed.map((f) => `${f.platform}: ${f.error}`).join('; ').slice(0, 500) : null;
  writeState(cur);

  return {
    ok: posted.length > 0,
    runId: id,
    at,
    creative: { product: c.product, url: c.url, rendered: row.text },
    copy: copyMeta,
    posted: posted.map((r) => ({ platform: r.platform, id: r.id, url: r.url })),
    failed: failed.map((r) => ({ platform: r.platform, error: r.error, needs: r.needs, duplicate: r.duplicate })),
    ads,
    unknown,
  };
}

/* ── Ledger read ─────────────────────────────────────────────────────────── */
function log(limit) {
  const n = Math.max(1, Math.min(Number(limit) || 50, 500));
  let lines = [];
  try { lines = fs.readFileSync(LEDGER_FILE, 'utf8').trim().split('\n').filter(Boolean); } catch (_) {}
  return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean).reverse();
}

/* ── Routes ──────────────────────────────────────────────────────────────── */
function mountMetaAgent(app, deps) {
  const requireOwner = (deps && deps.requireOwner) || ((req, res, next) => next());
  // The live plan catalogue is passed in from index.js (one source of pricing),
  // so a repriced plan reaches Muse's copy with no second list to maintain.
  const catalog = (deps && typeof deps.catalog === 'function') ? deps.catalog : () => null;
  const base = '/api/meta-agent';

  app.get(`${base}/health`, (_req, res) => {
    try {
      const s = readState();
      const rows = platforms();
      res.json({ ok: true, at: new Date().toISOString(), configured: rows.filter((r) => r.configured).map((r) => r.key), platforms: rows.length, runs: s.runs, lastRunAt: s.lastRunAt });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.get(`${base}/status`, requireOwner, (_req, res) => {
    try { res.json({ ok: true, at: new Date().toISOString(), ...status() }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.get(`${base}/verify`, requireOwner, async (_req, res) => {
    try { res.json({ ok: true, at: new Date().toISOString(), platforms: await verifyAll() }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.get(`${base}/preview`, requireOwner, (req, res) => {
    const c = creative({ product: req.query.product || 'haksterai' });
    if (!c) return res.status(400).json({ ok: false, error: 'unknown product', products: Object.keys(adBots.PRODUCTS) });
    res.json({ ok: true, product: c.product, url: c.url, text: c.text, tags: c.tags, rendered: adBots.renderAd(c), platforms: platforms().map((p) => ({ key: p.key, configured: p.configured, needs: p.needs })) });
  });

  app.post(`${base}/post`, requireOwner, async (req, res) => {
    try {
      const b = req.body || {};
      if (b.approved !== true) return res.status(400).json({ ok: false, error: 'approved:true is required — posting is an explicit owner act' });
      if (!ALL_PLATFORMS.includes(b.platform)) return res.status(400).json({ ok: false, error: `unknown platform (expected ${ALL_PLATFORMS.join(', ')})` });
      const r = await postOne(b.platform, b, b);
      res.status(r.ok ? 200 : 400).json(r);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post(`${base}/campaign`, requireOwner, async (req, res) => {
    try {
      const r = await runCampaign(req.body || {});
      res.status(r.ok ? 200 : 400).json(r);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Paid ads — plan is free, launch creates PAUSED objects, activate is explicit.
  app.post(`${base}/ads/plan`, requireOwner, (req, res) => {
    const b = req.body || {};
    const c = creative(b);
    res.json({ ok: true, ads: metaAds.describe(), plan: metaAds.plan({ product: (c && c.product) || b.product, name: b.name, objective: b.objective, dailyBudgetCents: b.dailyBudgetCents, targeting: b.targeting, creative: { message: b.message || (c ? adBots.renderAd(c) : ''), link: (c && c.url) || b.url, imageUrl: b.imageUrl, pageId: b.pageId } }) });
  });

  app.post(`${base}/ads/launch`, requireOwner, async (req, res) => {
    try {
      const b = req.body || {};
      const c = creative(b);
      const r = await metaAds.launch({ product: (c && c.product) || b.product, name: b.name, objective: b.objective, dailyBudgetCents: b.dailyBudgetCents, targeting: b.targeting, creative: { message: b.message || (c ? adBots.renderAd(c) : ''), link: (c && c.url) || b.url, imageUrl: b.imageUrl, pageId: b.pageId }, confirm: b.confirm === true });
      res.status(r.ok ? 200 : 400).json(r);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post(`${base}/ads/activate`, requireOwner, async (req, res) => {
    try {
      const b = req.body || {};
      if (!b.objectId) return res.status(400).json({ ok: false, error: 'objectId is required' });
      const r = await metaAds.activate(b.objectId, { confirm: b.confirm === true });
      res.status(r.ok ? 200 : 400).json(r);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post(`${base}/ads/pause`, requireOwner, async (req, res) => {
    try {
      const b = req.body || {};
      if (!b.objectId) return res.status(400).json({ ok: false, error: 'objectId is required' });
      res.json(await metaAds.pause(b.objectId));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ── Muse — our own copywriter on our own lane ────────────────────────────
  // Lane: `claude-cli`, whose wire model is deepseek-v4.1-flash:cloud on this
  // box's relay (§22, §35, §38.3). Facts are the live promo + live catalogue;
  // a draft that invents money or drops the link/code is rejected and the
  // static line is used instead (§10, §13).
  app.get(`${base}/muse/brief`, requireOwner, (req, res) => {
    try {
      const b = museCopy.brief({ product: req.query.product || 'haksterai', plans: catalog() });
      if (!b) return res.status(400).json({ ok: false, error: 'unknown product', products: Object.keys(adBots.PRODUCTS) });
      res.json({ ok: true, at: new Date().toISOString(), copy: laneInfo(), brief: b, products: Object.keys(adBots.PRODUCTS) });
    } catch (e2) { res.status(500).json({ ok: false, error: e2.message }); }
  });

  // Writes a draft only — it never posts. Posting stays approved:true on
  // /post or /campaign (a public, outward-facing action is the owner's).
  app.post(`${base}/muse/copy`, requireOwner, async (req, res) => {
    try {
      const b = req.body || {};
      const gen = await museCopy.generate({
        product: b.product || 'haksterai', platform: b.platform, tone: b.tone, maxChars: b.maxChars, plans: catalog(),
      }, { lane: b.lane });
      res.status(gen.ok ? 200 : 400).json({ ok: gen.ok, at: new Date().toISOString(), ...gen, products: Object.keys(adBots.PRODUCTS) });
    } catch (e2) { res.status(500).json({ ok: false, error: e2.message }); }
  });

  app.get(`${base}/log`, requireOwner, (req, res) => {
    try { const rows = log(req.query.limit); res.json({ ok: true, count: rows.length, rows }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  return app;
}

module.exports = { mountMetaAgent, platforms, status, verifyAll, postOne, runCampaign, log, creative, ALL_PLATFORMS, ADBOTS_PLATFORMS, metaAds, social, adBots };
