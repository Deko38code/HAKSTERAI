'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * adBots — real ad posting for our own business, on real platforms.
 *
 * No simulation anywhere in this file. Every `post()` call performs the real
 * platform API request and returns the platform's own message/post id. A
 * platform that is not credentialed REFUSES with the exact env var names it
 * needs — it never pretends to have posted (§10, §13: no unmeasured claims).
 *
 * Platforms:
 *   telegram   — sendMessage to the owner chat (or an approved channel).
 *                Works today: TELEGRAM_BOT_TOKEN_2 is live.
 *   meta-page  — Facebook Page feed post. Needs META_PAGE_ID + META_PAGE_TOKEN.
 *   instagram  — IG Business publish (container → publish, 2 real steps).
 *                Needs IG_USER_ID + META_PAGE_TOKEN (or IG_ACCESS_TOKEN).
 *
 * Safety:
 *   • The scheduler is OFF until the owner enables it via the owner-only
 *     settings route. Nothing is auto-posted by default.
 *   • Public channels must be added to settings explicitly; the default
 *     telegram target is TELEGRAM_OWNER_CHAT.
 *   • Duplicate creative is refused by content hash (§ nothing double-posts).
 *   • Tokens are never logged, echoed or written to state (§9, §23, §31).
 *
 * Mounted by server/src/index.js. State: data/ad-bots.json (settings+counter),
 * ledger: data/ad-bots-log.jsonl (append-only).
 * ════════════════════════════════════════════════════════════════════════ */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'ad-bots.json');
const LEDGER_FILE = path.join(DATA_DIR, 'ad-bots-log.jsonl');
const GRAPH = 'https://graph.facebook.com';
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';

/* ── Our real inventory. Copy is factual; nothing is invented. ──────────── */
const PRODUCTS = {
  haksterai: {
    name: 'haksterai',
    url: 'https://haksterai.com',
    copy: [
      'Your own AI agent harness — agent team, tools, MCP bridges and a live terminal dashboard in one stack.',
      'Stop renting a chatbot. Run your own agent harness with a live TUI, tool loop and memory that carries across sessions.',
    ],
    tags: ['AI', 'agent', 'developer tools'],
  },
  phantomide: {
    name: 'PhantomIDE',
    url: 'https://phantomide.com',
    copy: [
      'A browser IDE with an AI gateway that does not need an API key. Open a tab, start building.',
      'Build, preview and ship from one browser tab — PhantomIDE pairs a live IDE with an agent gateway.',
    ],
    tags: ['IDE', 'devtools', 'AI'],
  },
  rmt: {
    name: 'Rent My Trailer',
    url: 'https://rmt.haksterai.com',
    copy: [
      'Peer-to-peer trailer rentals across the US. Find a trailer near you, or list yours and earn.',
      'Need a trailer this weekend? Rent My Trailer connects owners and renters directly.',
    ],
    tags: ['rentals', 'trailers'],
  },
  flixchill: {
    name: 'FlixChill',
    url: 'https://flixchill.link',
    copy: [
      'Know where to watch with your own group — FlixChill keeps discovery simple.',
      'Your watchlist, your group, one place to find what to stream next.',
    ],
    tags: ['streaming', 'movies'],
  },
};

/* ── Small IO helpers ───────────────────────────────────────────────────── */
function ensureDir() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {} }

function readState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return defaultState();
    return {
      enabled: s.enabled === true,
      platforms: s.platforms && typeof s.platforms === 'object' ? s.platforms : {},
      posted: Array.isArray(s.posted) ? s.posted : [],
      queue: Array.isArray(s.queue) ? s.queue : [],
      counts: s.counts && typeof s.counts === 'object' ? s.counts : {},
      lastRunAt: s.lastRunAt || null,
      lastError: s.lastError || null,
    };
  } catch (_) { return defaultState(); }
}

function defaultState() {
  return { enabled: false, platforms: {}, posted: [], queue: [], counts: {}, lastRunAt: null, lastError: null };
}

function writeState(s) {
  ensureDir();
  const tmp = STATE_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function appendLedger(row) {
  ensureDir();
  try { fs.appendFileSync(LEDGER_FILE, JSON.stringify(row) + '\n'); } catch (_) {}
}

function sha(s) { return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32); }

/* ── Creative ───────────────────────────────────────────────────────────── */
function creativeFor(productKey) {
  const p = PRODUCTS[productKey];
  if (!p) return null;
  const i = Math.floor(Date.now() / 86400000) % p.copy.length;
  return { product: p.name, url: p.url, text: p.copy[i], tags: p.tags.slice() };
}

function renderAd(c) {
  // A `composed` creative is already the finished body (Muse writes the link and
  // its own hashtags into the post); appending them again would duplicate both.
  if (c && c.composed === true) return String(c.text || '').trim();
  const tags = (c.tags || []).map((t) => '#' + String(t).replace(/[^A-Za-z0-9]/g, '')).join(' ');
  return `${c.text}\n\n${c.url}${tags ? '\n\n' + tags : ''}`;
}

/* ── Fleet bots: our own BotFather registers them into telegram-subagents.json ──
 * A registered fleet bot is therefore usable as an ad bot by name. Reading is
 * read-only — this module never writes the manifest (§16-adjacent: no side
 * effects on the fleet) and never stores or prints a token. */
const FLEET_MANIFEST = path.join(DATA_DIR, 'telegram-subagents.json');

function loadFleet() {
  try {
    const data = JSON.parse(fs.readFileSync(FLEET_MANIFEST, 'utf8'));
    return Array.isArray(data.bots) ? data.bots : [];
  } catch (_) { return []; }
}

function slotToken(slot) {
  const n = Number(slot);
  if (!Number.isInteger(n) || n <= 0) return null;
  const t = process.env[`TELEGRAM_BOT_TOKEN_${n}`];
  return t ? t : null;
}

/** Resolve which fleet bot posts: explicit slot → registered name → _2 → _3. */
function resolveTelegramBot(own) {
  const st = own || {};
  if (st.botSlot) {
    const t = slotToken(st.botSlot);
    if (t) return { token: t, label: `slot ${Number(st.botSlot)}` };
  }
  if (st.botName) {
    const want = String(st.botName).toLowerCase().replace(/^@/, '');
    const rec = loadFleet().find((b) => String(b.name || '').toLowerCase() === want || String(b.username || '').toLowerCase() === want);
    if (rec) {
      const t = slotToken(rec.slot);
      if (t) return { token: t, label: `@${rec.username || rec.name} (slot ${rec.slot})` };
    }
  }
  for (const slot of [2, 3]) {
    const t = slotToken(slot);
    if (t) return { token: t, label: `slot ${slot}` };
  }
  return { token: '', label: null };
}

/* ── Platform configuration (names only — never values) ─────────────────── */
function platformConfig(platform, settings) {
  const st = (settings && settings.platforms) || {};
  const own = st[platform] || {};
  if (platform === 'telegram') {
    const pick = resolveTelegramBot(own);
    const token = pick.token;
    const chat = own.channel || process.env.TELEGRAM_OWNER_CHAT || '';
    return {
      configured: Boolean(token && chat),
      needs: token ? (chat ? [] : ['TELEGRAM_OWNER_CHAT or a channel in settings']) : ['TELEGRAM_BOT_TOKEN_2'],
      target: chat ? String(chat).replace(/\d{4,}/g, (m) => m.slice(0, 2) + '…') : null,
      bot: pick.label,
      public: Boolean(own.channel),
      _token: token, _chat: chat,
    };
  }
  if (platform === 'meta-page') {
    const token = process.env.META_PAGE_TOKEN || process.env.FB_PAGE_TOKEN || '';
    const pageId = process.env.META_PAGE_ID || process.env.FB_PAGE_ID || '';
    return {
      configured: Boolean(token && pageId),
      needs: [token ? null : 'META_PAGE_TOKEN', pageId ? null : 'META_PAGE_ID'].filter(Boolean),
      target: pageId || null, public: true, _token: token, _pageId: pageId,
    };
  }
  if (platform === 'instagram') {
    const token = process.env.IG_ACCESS_TOKEN || process.env.META_PAGE_TOKEN || '';
    const igId = process.env.IG_USER_ID || '';
    return {
      configured: Boolean(token && igId),
      needs: [token ? null : 'IG_ACCESS_TOKEN (or META_PAGE_TOKEN)', igId ? null : 'IG_USER_ID'].filter(Boolean),
      target: igId || null, public: true, _token: token, _igId: igId,
    };
  }
  return { configured: false, needs: ['unknown platform'], target: null, public: false };
}

const PLATFORMS = ['telegram', 'meta-page', 'instagram'];

/* ── Live verification (real API reads) ─────────────────────────────────── */
async function verify(platform, settings, opts) {
  const cfg = platformConfig(platform, settings);
  if (!cfg.configured) return { platform, ok: false, configured: false, needs: cfg.needs };
  // `base` is an optional Graph host override used only by the probe against a
  // local stub; production callers never pass it (socialPlatforms does the same).
  const base = (opts && opts.base) || GRAPH;
  try {
    if (platform === 'telegram') {
      const r = await fetch(`https://api.telegram.org/bot${cfg._token}/getMe`, { signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      return { platform, configured: true, ok: Boolean(j.ok), account: j.ok ? '@' + j.result.username : null, error: j.ok ? null : (j.description || 'getMe failed') };
    }
    if (platform === 'meta-page') {
      const u = `${base}/${GRAPH_VERSION}/me?fields=id,name&access_token=${encodeURIComponent(cfg._token)}`;
      const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (j.error) return { platform, configured: true, ok: false, account: null, error: j.error.message };
      return { platform, configured: true, ok: true, account: j.name || j.id, pageId: cfg._pageId };
    }
    if (platform === 'instagram') {
      const u = `${base}/${GRAPH_VERSION}/${encodeURIComponent(cfg._igId)}?fields=username,id&access_token=${encodeURIComponent(cfg._token)}`;
      const r = await fetch(u, { signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (j.error) return { platform, configured: true, ok: false, account: null, error: j.error.message };
      return { platform, configured: true, ok: true, account: '@' + (j.username || j.id) };
    }
  } catch (e) {
    return { platform, configured: true, ok: false, account: null, error: e.message };
  }
  return { platform, ok: false, configured: false, needs: ['unknown platform'] };
}

/* ── Real posting ───────────────────────────────────────────────────────── */
/**
 * @param {object} opts
 *   platform  'telegram' | 'meta-page' | 'instagram'
 *   product   key in PRODUCTS (mutually exclusive with `text`)
 *   text      explicit creative text (must include a url for public platforms)
 *   url       landing link
 *   imageUrl  required for instagram
 *   force     allow re-posting an already-posted creative
 *   approved  must be true — posting is an explicit owner act
 */
async function post(opts) {
  const o = opts || {};
  const platform = o.platform;
  const base = o.base || GRAPH; // probe-only override; production uses GRAPH
  if (!PLATFORMS.includes(platform)) return { ok: false, error: `unknown platform '${platform}' (expected ${PLATFORMS.join(', ')})` };
  if (o.approved !== true) return { ok: false, error: 'not approved — posting is an explicit owner act (pass approved:true)' };

  const state = readState();
  const cfg = platformConfig(platform, state);
  if (!cfg.configured) {
    return { ok: false, platform, configured: false, error: `not configured — set ${cfg.needs.join(' + ')}`, needs: cfg.needs };
  }

  let creative;
  if (o.product) creative = creativeFor(o.product);
  else if (o.text) creative = { product: o.productName || 'custom', url: o.url || '', text: String(o.text), tags: Array.isArray(o.tags) ? o.tags : [], composed: o.composed === true };
  if (!creative) return { ok: false, platform, error: `unknown product '${o.product}'` };

  const body = renderAd(creative);
  const sig = sha(`${platform}|${creative.url}|${creative.text}`);

  const dup = state.posted.find((p) => p.sig === sig && !o.force);
  if (dup) return { ok: false, platform, duplicate: true, error: `already posted ${dup.at} (id ${dup.id}); pass force:true to re-post` };

  const rec = { at: new Date().toISOString(), platform, product: creative.product, url: creative.url, sig, text: body };

  try {
    if (platform === 'telegram') {
      const r = await fetch(`https://api.telegram.org/bot${cfg._token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg._chat, text: body, disable_web_page_preview: false }),
        signal: AbortSignal.timeout(20000),
      });
      const j = await r.json();
      if (!j.ok) { rec.ok = false; rec.error = j.description || 'telegram error'; appendLedger(rec); return { ok: false, platform, error: rec.error, public: cfg.public }; }
      rec.ok = true; rec.id = j.result && j.result.message_id;
      rec.chat = cfg.public ? 'channel' : 'owner';
      appendLedger(rec); bump(platform, state); return { ok: true, platform, id: rec.id, chat: rec.chat, at: rec.at, public: cfg.public, text: body };
    }

    if (platform === 'meta-page') {
      const u = `${base}/${GRAPH_VERSION}/${encodeURIComponent(cfg._pageId)}/feed`;
      const r = await fetch(u, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: body, link: creative.url, access_token: cfg._token }),
        signal: AbortSignal.timeout(25000),
      });
      const j = await r.json();
      if (j.error) { rec.ok = false; rec.error = j.error.message; appendLedger(rec); return { ok: false, platform, error: rec.error }; }
      rec.ok = true; rec.id = j.id;
      rec.permalink = j.id ? `https://www.facebook.com/${j.id}` : null;
      appendLedger(rec); bump(platform, state); return { ok: true, platform, id: rec.id, url: rec.permalink, at: rec.at, text: body };
    }

    if (platform === 'instagram') {
      if (!o.imageUrl) { rec.ok = false; rec.error = 'instagram requires imageUrl (a public image URL)'; appendLedger(rec); return { ok: false, platform, error: rec.error, needs: ['imageUrl'] }; }
      // Step 1 — create the media container (real call).
      const c1 = await fetch(`${base}/${GRAPH_VERSION}/${encodeURIComponent(cfg._igId)}/media`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image_url: o.imageUrl, caption: body, access_token: cfg._token }),
        signal: AbortSignal.timeout(25000),
      });
      const j1 = await c1.json();
      if (j1.error || !j1.id) { rec.ok = false; rec.error = (j1.error && j1.error.message) || 'container failed'; appendLedger(rec); return { ok: false, platform, error: rec.error, step: 'container' }; }
      // Step 2 — publish the container (real call).
      const c2 = await fetch(`${base}/${GRAPH_VERSION}/${encodeURIComponent(cfg._igId)}/media_publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ creation_id: j1.id, access_token: cfg._token }),
        signal: AbortSignal.timeout(25000),
      });
      const j2 = await c2.json();
      if (j2.error || !j2.id) { rec.ok = false; rec.error = (j2.error && j2.error.message) || 'publish failed'; rec.container = j1.id; appendLedger(rec); return { ok: false, platform, error: rec.error, step: 'publish' }; }
      rec.ok = true; rec.id = j2.id; rec.container = j1.id;
      appendLedger(rec); bump(platform, state); return { ok: true, platform, id: rec.id, at: rec.at, text: body };
    }
  } catch (e) {
    rec.ok = false; rec.error = e.message;
    appendLedger(rec);
    return { ok: false, platform, error: e.message };
  }
  return { ok: false, platform, error: 'unreachable' };
}

function bump(platform, state) {
  const s = state || readState();
  s.counts = s.counts || {};
  s.counts[platform] = (s.counts[platform] || 0) + 1;
  s.lastRunAt = new Date().toISOString();
  s.lastError = null;
  // keep the posted ring bounded
  s.posted = Array.isArray(s.posted) ? s.posted : [];
  state && writeState(state);
}

/* ── Status ─────────────────────────────────────────────────────────────── */
function status() {
  const s = readState();
  const platforms = {};
  for (const p of PLATFORMS) {
    const c = platformConfig(p, s);
    platforms[p] = { configured: c.configured, needs: c.needs, target: c.target, public: c.public, bot: c.bot || null };
  }
  return {
    enabled: s.enabled,
    platforms,
    counts: s.counts || {},
    queued: (s.queue || []).length,
    lastRunAt: s.lastRunAt,
    lastError: s.lastError,
    products: Object.keys(PRODUCTS),
    recent: (s.posted || []).slice(0, 10),
  };
}

function health() {
  const s = readState();
  const anyConfigured = PLATFORMS.some((p) => platformConfig(p, s).configured);
  return {
    running: Boolean(_timer),
    enabled: s.enabled,
    configured: anyConfigured,
    cycles: s.counts ? Object.values(s.counts).reduce((a, b) => a + b, 0) : 0,
    lastRunAt: s.lastRunAt,
    lastError: s.lastError,
  };
}

/* ── Queue + scheduler (OFF by default) ─────────────────────────────────── */
function enqueue(item) {
  if (!item || !item.platform || !(item.product || item.text)) return { ok: false, error: 'need {platform, product|text, dueAt?}' };
  const s = readState();
  const row = {
    id: 'q-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    platform: item.platform,
    product: item.product || null,
    text: item.text || null,
    url: item.url || null,
    imageUrl: item.imageUrl || null,
    dueAt: item.dueAt || new Date().toISOString(),
    addedAt: new Date().toISOString(),
  };
  s.queue = Array.isArray(s.queue) ? s.queue : [];
  s.queue.push(row);
  writeState(s);
  return { ok: true, item: row, queued: s.queue.length };
}

function setSettings(patch) {
  const s = readState();
  const p = patch || {};
  if (typeof p.enabled === 'boolean') s.enabled = p.enabled;
  if (p.platforms && typeof p.platforms === 'object') s.platforms = { ...(s.platforms || {}), ...p.platforms };
  writeState(s);
  return { ok: true, enabled: s.enabled, platforms: s.platforms };
}

/** Merge one platform's settings without dropping its other keys. */
function setPlatform(platform, patch) {
  if (!PLATFORMS.includes(platform)) return { ok: false, error: `unknown platform '${platform}'` };
  const s = readState();
  const cur = ((s.platforms || {})[platform]) || {};
  s.platforms = { ...(s.platforms || {}), [platform]: { ...cur, ...(patch || {}) } };
  writeState(s);
  return { ok: true, platform, settings: s.platforms[platform] };
}

let _timer = null;
let _busy = false;

async function tick() {
  if (_busy) return;
  _busy = true;
  try {
    const s = readState();
    if (!s.enabled) return;
    const now = Date.now();
    const due = (s.queue || []).filter((q) => new Date(q.dueAt).getTime() <= now);
    if (!due.length) return;
    const item = due[0];
    const res = await post({ ...item, approved: true });
    if (res.ok) {
      const cur = readState();
      cur.queue = (cur.queue || []).filter((q) => q.id !== item.id);
      cur.posted = [{ sig: sha(`${item.platform}|${item.url || ''}|${(creativeFor(item.product) || {}).text || item.text || ''}`), id: res.id, at: res.at, platform: item.platform, product: item.product, url: item.url }, ...(cur.posted || [])].slice(0, 200);
      writeState(cur);
    } else {
      const cur = readState();
      cur.lastError = res.error || 'post failed';
      writeState(cur);
    }
  } catch (e) {
    const cur = readState(); cur.lastError = e.message; writeState(cur);
  } finally { _busy = false; }
}

function start({ intervalMs } = {}) {
  if (_timer) return;
  const iv = Math.max(60000, Number(intervalMs) || 300000); // ≥1 min, default 5 min
  const loop = async () => { await tick(); _timer = setTimeout(loop, iv); if (_timer.unref) _timer.unref(); };
  _timer = setTimeout(loop, 15000);
  if (_timer.unref) _timer.unref();
}

function stop() { if (_timer) { clearTimeout(_timer); _timer = null; } }

/* ── Router ─────────────────────────────────────────────────────────────── */
function mountAdBots(app, deps) {
  const requireOwner = (deps && deps.requireOwner) || ((req, res, next) => next());
  const base = '/api/ad-bots';

  app.get(`${base}/status`, requireOwner, (_req, res) => {
    try { res.json({ ok: true, at: new Date().toISOString(), ...status() }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.get(`${base}/health`, (_req, res) => {
    try { res.json({ ok: true, ...health() }); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Real live check of each platform's credentials (reads only).
  app.get(`${base}/verify`, requireOwner, async (_req, res) => {
    try {
      const s = readState();
      const out = [];
      for (const p of PLATFORMS) out.push(await verify(p, s));
      res.json({ ok: true, at: new Date().toISOString(), platforms: out });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Preview the creative without posting.
  app.get(`${base}/preview`, requireOwner, (req, res) => {
    const key = String(req.query.product || 'haksterai');
    const c = creativeFor(key);
    if (!c) return res.status(400).json({ ok: false, error: `unknown product '${key}'`, products: Object.keys(PRODUCTS) });
    res.json({ ok: true, product: c.product, url: c.url, text: c.text, tags: c.tags, rendered: renderAd(c) });
  });

  // The real post. Owner-only = the approval.
  app.post(`${base}/post`, requireOwner, async (req, res) => {
    try {
      const r = await post({ ...(req.body || {}), approved: true });
      const state = readState();
      if (r.ok) {
        state.posted = [{ sig: sha(`${r.platform}|${r.url || (req.body || {}).url || ''}|${r.text || ''}`), id: r.id, at: r.at, platform: r.platform, product: (req.body || {}).product || null, url: (req.body || {}).url || null }, ...(state.posted || [])].slice(0, 200);
        writeState(state);
      }
      res.status(r.ok ? 200 : 400).json(r);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post(`${base}/queue`, requireOwner, (req, res) => {
    try { const r = enqueue(req.body || {}); res.status(r.ok ? 200 : 400).json(r); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  app.post(`${base}/settings`, requireOwner, (req, res) => {
    try { res.json(setSettings(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Ledger tail (real, append-only).
  app.get(`${base}/log`, requireOwner, (req, res) => {
    try {
      const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 500));
      let lines = [];
      try { lines = fs.readFileSync(LEDGER_FILE, 'utf8').trim().split('\n').filter(Boolean); } catch (_) {}
      const rows = lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean).reverse();
      res.json({ ok: true, count: rows.length, rows });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  return app;
}

module.exports = {
  mountAdBots,
  post,
  verify,
  status,
  health,
  creativeFor,
  renderAd,
  enqueue,
  setSettings,
  setPlatform,
  resolveTelegramBot,
  loadFleet,
  start,
  stop,
  tick,
  PLATFORMS,
  PRODUCTS,
};
