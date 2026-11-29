'use strict';
/**
 * Marketplace security posture — READ ONLY.
 *
 * The Telegram marketplace (catalog mini app + the /marketplace page) is a
 * storefront, so the checks that matter are about truth: nothing published that
 * was not verified, no invented build names, no placeholder or self-test listing
 * leaking into the public feed, and no sale row that cannot actually be sold.
 *
 * This module never writes, never deletes, never restarts anything and never
 * changes a listing. It reads the marketplace tables and, at most, performs a
 * bounded HTTPS GET against the site_url of items that are ALREADY public — the
 * same check the publish path performs. A finding is reported for the owner to
 * act on; nothing is auto-corrected.
 *
 * Results are cached for 60s so a dashboard polling it cannot turn into a
 * crawler. `audit({ fresh: true })` bypasses the cache.
 */

const fs = require('fs');
const path = require('path');
const marketplace = require('./telegramMarketplace');

const CACHE_MS = 60 * 1000;
const VERIFY_LIMIT = 12;             // never crawl more than this per audit
const VERIFY_TIMEOUT_MS = 5000;      // per-URL ceiling
const VERIFY_BUDGET_MS = 9000;       // whole verification phase ceiling
const STALE_LOG_MS = 7 * 24 * 60 * 60 * 1000;

// Names that mean "this is not a real product". A public item matching this is a
// hard fail; a hidden one is only a warning (left for the owner to clear).
const PLACEHOLDER_RE = /(^|[-_\s])(selftest|self-test|automation|dummy|example|placeholder|lorem|fake|sample|probe|test)([-_\s]|$)/i;
const BOT_RE = /^[A-Za-z][A-Za-z0-9_]{3,62}bot$/i;

let cache = { at: 0, value: null };

function check(id, label, state, detail) {
  return { id, label, state, detail: String(detail == null ? '' : detail).slice(0, 400) };
}

async function verifyOne(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return { ok: false, error: 'not https' };
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      headers: { accept: 'text/html,*/*;q=0.5' },
    });
    let finalHttps = true;
    try { finalHttps = new URL(res.url || url).protocol === 'https:'; } catch { finalHttps = false; }
    if (!finalHttps) return { ok: false, error: 'redirected off https' };
    if (res.status !== 200) return { ok: false, error: 'HTTP ' + res.status };
    return { ok: true };
  } catch (err) {
    const name = err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || 'fetch failed';
    return { ok: false, error: String(name).slice(0, 120) };
  }
}

async function verifyAll(items) {
  const limited = (items || []).filter((i) => i && i.siteUrl).slice(0, VERIFY_LIMIT);
  const results = new Map();
  let cursor = 0;
  const deadline = Date.now() + VERIFY_BUDGET_MS;
  async function worker() {
    while (cursor < limited.length && Date.now() < deadline) {
      const item = limited[cursor++];
      // eslint-disable-next-line no-await-in-loop
      results.set(item.slug, await verifyOne(item.siteUrl));
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  const unchecked = items.length - results.size;
  return { results, unchecked };
}

function looksFake(item) {
  return PLACEHOLDER_RE.test(String(item.slug || '')) || PLACEHOLDER_RE.test(String(item.name || ''));
}

// Any *.bak-* file left under public/ is copied into dist/ and served as a page.
// That is how an old marketplace page kept advertising placeholder builds after
// the real page was fixed — so the audit looks for them.
function servedBackupFiles(dir, limit = 300) {
  const out = [];
  const stack = [dir];
  try {
    while (stack.length && out.length < limit) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = path.join(cur, e.name);
        if (e.isDirectory()) {
          if (!/^(node_modules|\.git)$/.test(e.name)) stack.push(full);
          continue;
        }
        if (/\.(bak|orig|swp|save)([-.]|$)/i.test(e.name)) out.push(path.relative(dir, full));
        if (out.length >= limit) break;
      }
    }
  } catch { /* unreadable tree: report nothing rather than guess */ }
  return out;
}

function ageOfLog() {
  const file = marketplace.paths && marketplace.paths.LOG_FILE;
  if (!file) return { exists: false };
  try {
    const st = fs.statSync(file);
    return { exists: true, mtime: st.mtime.toISOString(), ageMs: Date.now() - st.mtimeMs, bytes: st.size };
  } catch {
    return { exists: false };
  }
}

async function compute({ verifyUrls }) {
  const startedAt = Date.now();
  const checks = [];

  let all;
  let pub;
  try {
    all = marketplace.listItems();
    pub = marketplace.listItems({ publicOnly: true });
  } catch (err) {
    return {
      ok: false,
      at: new Date().toISOString(),
      ms: Date.now() - startedAt,
      verified: false,
      checks: [check('catalog_read', 'Catalog readable', 'fail', err.message)],
      findings: ['catalog unreadable: ' + err.message],
      summary: {},
    };
  }

  checks.push(check('catalog_read', 'Catalog readable', 'ok', `${all.length} item(s), ${pub.length} public`));

  // 1. Public items must be complete and https.
  const incomplete = pub.filter((i) => !i.name || !i.slug || !i.siteUrl);
  const nonHttps = pub.filter((i) => {
    try { return new URL(i.siteUrl).protocol !== 'https:'; } catch { return true; }
  });
  checks.push(check(
    'public_complete',
    'Every public item has a name and an HTTPS site_url',
    incomplete.length || nonHttps.length ? 'fail' : 'ok',
    incomplete.length || nonHttps.length
      ? [...incomplete.map((i) => i.slug || '(no slug)'), ...nonHttps.map((i) => i.slug + ' (not https)')].join(', ')
      : `${pub.length} public item(s) complete`
  ));

  // 2. No invented / placeholder names in the public feed.
  const fakePublic = pub.filter(looksFake);
  const fakeHidden = all.filter((i) => i.status !== 'published' && looksFake(i));
  checks.push(check(
    'no_placeholders',
    'No placeholder or self-test builds in the public catalog',
    fakePublic.length ? 'fail' : (fakeHidden.length ? 'warn' : 'ok'),
    fakePublic.length
      ? 'PUBLIC: ' + fakePublic.map((i) => i.slug).join(', ')
      : (fakeHidden.length ? `${fakeHidden.length} hidden test row(s) — review, removal needs owner approval` : 'none')
  ));

  // 3. A public item that cannot be priced cannot be sold honestly.
  const unpriced = pub.filter((i) => i.priceCents === null || i.priceCents === undefined || Number(i.priceCents) < 1);
  checks.push(check(
    'pricing',
    'Every public item has a real price',
    unpriced.length ? 'warn' : 'ok',
    unpriced.length ? 'unpriced: ' + unpriced.map((i) => i.slug).join(', ') : 'all public items priced'
  ));

  // 4. Live URL verification — the same guarantee the publish path makes.
  let verified = false;
  if (!verifyUrls) {
    checks.push(check('url_live', 'Public site_urls answer HTTPS 200', 'info', 'skipped (verification off)'));
  } else if (!pub.length) {
    verified = true;
    checks.push(check('url_live', 'Public site_urls answer HTTPS 200', 'ok', 'nothing public to verify'));
  } else {
    const { results, unchecked } = await verifyAll(pub);
    const failures = [];
    for (const [slug, r] of results) if (!r.ok) failures.push(`${slug} → ${r.error}`);
    verified = failures.length === 0 && unchecked === 0;
    const detail = failures.length
      ? failures.join('; ')
      : `all ${results.size} public URL(s) answered 200` + (unchecked > 0 ? ` · ${unchecked} not checked (bounded)` : '');
    checks.push(check('url_live', 'Public site_urls answer HTTPS 200', failures.length ? 'fail' : (unchecked ? 'warn' : 'ok'), detail));
  }

  // 5. Consent hygiene — a fabricated chat id is a sign of test traffic.
  let consents = [];
  try { consents = marketplace.listConsents(); } catch { consents = []; }
  const oddChats = consents.filter((c) => !/^-?\d+$/.test(String(c.chat_id || '')));
  checks.push(check(
    'consent_ids',
    'Only real Telegram chat ids hold consent',
    oddChats.length ? 'warn' : 'ok',
    oddChats.length ? `${oddChats.length} non-numeric chat id(s)` : `${consents.length} consent row(s), all numeric`
  ));

  // 6. The bot the opt-in link points at must be a real bot handle.
  let info = {};
  try { info = marketplace.publicInfo() || {}; } catch { info = {}; }
  const botOk = BOT_RE.test(String(info.bot || '')) && String(info.deepLink || '').startsWith('https://t.me/');
  checks.push(check(
    'bot_config',
    'Opt-in deep link points at a real bot',
    botOk ? 'ok' : 'warn',
    botOk ? '@' + info.bot : 'MARKETPLACE_BOT_USERNAME is missing or malformed'
  ));

  // 7. The append-only log is the evidence trail for every send.
  const log = ageOfLog();
  checks.push(check(
    'log_freshness',
    'Marketplace log present and current',
    !log.exists ? 'warn' : (log.ageMs > STALE_LOG_MS ? 'warn' : 'ok'),
    !log.exists ? 'log file missing' : `last write ${log.mtime}`
  ));

  const pubDir = path.join(__dirname, '..', '..', 'public');
  const servedBackups = servedBackupFiles(pubDir);
  checks.push(check(
    'served_backups',
    'No backup files are served from public/',
    servedBackups.length ? 'warn' : 'ok',
    servedBackups.length
      ? servedBackups.slice(0, 5).join(', ') + (servedBackups.length > 5 ? ` (+${servedBackups.length - 5} more)` : '')
      : 'none'
  ));

  const findings = checks
    .filter((c) => c.state === 'fail' || c.state === 'warn')
    .map((c) => `${c.state === 'fail' ? 'FAIL' : 'WARN'} ${c.label}: ${c.detail}`);

  const byStatus = all.reduce((acc, i) => { acc[i.status] = (acc[i.status] || 0) + 1; return acc; }, {});

  return {
    ok: !checks.some((c) => c.state === 'fail'),
    at: new Date().toISOString(),
    ms: Date.now() - startedAt,
    verified,
    checks,
    findings,
    summary: {
      items: all.length,
      public: pub.length,
      published: byStatus.published || 0,
      hidden: byStatus.hidden || 0,
      drafts: byStatus.draft || 0,
      testRows: fakeHidden.length,
      servedBackups: servedBackups.length,
      consents: consents.length,
      nonNumericChats: oddChats.length,
    },
  };
}

async function audit({ fresh = false, verifyUrls = true } = {}) {
  if (!fresh && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;
  let value;
  try {
    value = await compute({ verifyUrls });
  } catch (err) {
    value = {
      ok: false,
      at: new Date().toISOString(),
      ms: 0,
      verified: false,
      checks: [check('audit_error', 'Marketplace audit ran', 'fail', err.message)],
      findings: ['audit failed: ' + err.message],
      summary: {},
    };
  }
  cache = { at: Date.now(), value };
  return value;
}

// Compact one-liner for the security-agents sweep brief.
function briefLine(result) {
  if (!result || !result.summary) return 'marketplace: not observed';
  const s = result.summary;
  const fails = (result.checks || []).filter((c) => c.state === 'fail').map((c) => c.id);
  return `marketplace: ${result.ok ? 'OK' : 'ATTENTION'} · ${s.public} public / ${s.items} total · ${s.consents} consents`
    + (fails.length ? ` · failing: ${fails.join(', ')}` : '');
}

module.exports = { audit, briefLine, _verifyOne: verifyOne };
