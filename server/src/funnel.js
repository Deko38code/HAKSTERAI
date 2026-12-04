'use strict';
/**
 * funnel.js — free, owner-readable acquisition funnel for HaksterAI.
 *
 * Every free channel we post to (Telegram, Facebook Page, X, ...) points at a
 * campaign link so a visit can be attributed before it becomes a signup or a
 * payment. This module only records and counts: it never bills, never sends
 * anything, and never touches another project (CLAUDE.md §16, §19, §51.5).
 *
 * Storage: server/data/funnel-events.jsonl — append-only, one JSON object per
 * line. No secret is ever stored; a chat/visit is kept only as a short sha256
 * prefix so unique visitors can be counted without keeping an identifier
 * (§9, §23, §25).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const EVENTS_FILE = path.join(DATA_DIR, 'funnel-events.jsonl');

const TYPES = new Set(['click', 'tg_start', 'consent', 'plans_view', 'checkout', 'purchase']);

// Redirect destinations are whitelisted so /r/<campaign> can never be used as
// an open redirect. Relative paths (single leading slash) are always allowed.
const DEST_ALLOW = [
  'haksterai.com', 'www.haksterai.com',
  'phantomide.com', 'www.phantomide.com',
  'junkalot.co', 'www.junkalot.co',
  'flixchill.link', 'www.flixchill.link',
];

function slug(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'direct';
}

function hashId(v) {
  if (v == null || v === '') return null;
  try {
    return crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 12);
  } catch { return null; }
}

function recordEvent({ type, campaign, source = null, visitor = null, extra = null } = {}) {
  if (!TYPES.has(type)) return false;
  const row = { ts: new Date().toISOString(), type, campaign: slug(campaign) };
  if (source) row.source = String(source).slice(0, 40);
  if (visitor) row.visitor = hashId(visitor);
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) row.extra = extra;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(row) + '\n');
    return true;
  } catch (e) {
    console.error('[funnel] write failed:', e.message);
    return false;
  }
}

function readEvents({ sinceMs = null } = {}) {
  let raw = '';
  try { raw = fs.readFileSync(EVENTS_FILE, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (sinceMs && Date.parse(row.ts) < sinceMs) continue;
    out.push(row);
  }
  return out;
}

function summary({ days = 30 } = {}) {
  const sinceMs = days > 0 ? Date.now() - days * 86400000 : null;
  const events = readEvents({ sinceMs });
  const campaigns = {};
  const totals = {};
  for (const t of TYPES) totals[t] = 0;
  const unique = {}; // campaign -> Set(visitor)
  for (const e of events) {
    const c = (campaigns[e.campaign] = campaigns[e.campaign] || { campaign: e.campaign });
    c[e.type] = (c[e.type] || 0) + 1;
    totals[e.type] = (totals[e.type] || 0) + 1;
    if (e.visitor) (unique[e.campaign] = unique[e.campaign] || new Set()).add(e.visitor);
  }
  const rows = Object.values(campaigns)
    .map(c => {
      const u = unique[c.campaign] ? unique[c.campaign].size : 0;
      const click = c.click || 0, start = c.tg_start || 0, consent = c.consent || 0, purchase = c.purchase || 0;
      return {
        ...c,
        uniqueVisitors: u,
        startRate: click ? +(start / click * 100).toFixed(1) : null,
        consentRate: start ? +(consent / start * 100).toFixed(1) : null,
        purchaseRate: consent ? +(purchase / consent * 100).toFixed(1) : null,
      };
    })
    .sort((a, b) => (b.click || 0) - (a.click || 0) || (b.tg_start || 0) - (a.tg_start || 0));
  return { generatedAt: new Date().toISOString(), days, totals, rows };
}

function safeDest(to) {
  const fallback = '/plans/';
  if (!to) return fallback;
  const v = String(to).trim();
  if (v.startsWith('/') && !v.startsWith('//')) return v;
  try {
    const u = new URL(v);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && DEST_ALLOW.includes(u.hostname)) return u.toString();
  } catch { /* not a URL */ }
  return fallback;
}

function mount(app, opts = {}) {
  const requireOwner = typeof opts.requireOwner === 'function' ? opts.requireOwner : (req, res, next) => next();

  // Public: /r/<campaign>?to=/plans/ — records the click, then redirects.
  app.get('/r/:campaign', (req, res) => {
    const campaign = req.params.campaign;
    const dest = safeDest(req.query.to);
    let ref = null;
    try { ref = req.get('referer') ? new URL(req.get('referer')).hostname : null; } catch { /* no referer */ }
    recordEvent({
      type: 'click',
      campaign,
      source: ref || 'direct',
      visitor: `${req.ip || ''}|${req.get('user-agent') || ''}`,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.redirect(302, dest);
  });

  // Owner: read the funnel by campaign.
  app.get('/api/admin/funnel', requireOwner, (req, res) => {
    const days = Math.max(0, Math.min(365, parseInt(req.query.days || '30', 10) || 30));
    res.json(summary({ days }));
  });
}

module.exports = { recordEvent, hashId, summary, mount, slug, safeDest, TYPES, EVENTS_FILE };
