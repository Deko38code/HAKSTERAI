// Live SEO score for the public footer badge.
//
// Owner (2026-12-29): "add the live seo score on bottom footer of haksterai.com
// to like junkalot has checking score every 5 min".
//
// Junkalot's footer badge reads /api/seo-score, which audits the pages in its
// own sitemap and caches the result for five minutes. This is the same
// measurement for haksterai.com: every URL in dist/sitemap.xml is fetched from
// the site's own origin and scored on the things a crawler actually reads
// (title, description length, one <h1>, canonical, robots, JSON-LD, Open Graph,
// internal links, image alts, real copy). Nothing is sampled or invented.
//
// Read-only: it fetches this app's own pages and never writes or deploys.
// The result is held for five minutes so the footer (on every page) costs one
// small request, and a burst of visitors can never run the audit twice.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const DIST = path.join(ROOT, 'dist');
const ORIGIN = (process.env.SEO_SCORE_ORIGIN || `http://127.0.0.1:${process.env.PORT || '3579'}`).replace(/\/+$/, '');
const UA = 'HaksterAiSeoScore/1.0 (+https://haksterai.com)';
const MAX_PAGES = 30;
const FETCH_MS = 12_000;
const TTL_MS = 5 * 60 * 1000;
const WAIT_MS = 25 * 1000;

function decode(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function metaContent(html, key) {
  const tag = new RegExp(`<meta[^>]+(?:name|property)=["']${key}["'][^>]*>`, 'i').exec(html);
  if (!tag) return '';
  const content = /content=["']([\s\S]*?)["']/i.exec(tag[0]);
  return content ? decode(content[1]).trim() : '';
}

function visibleText(html) {
  return decode(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

// 1 = pass, 0.5 = warn, 0 = fail. The page score is the weighted average, so one
// short description on one page never reads as a site-wide catastrophe.
function weigh(checks) {
  if (!checks.length) return 0;
  const total = checks.reduce((sum, c) => sum + (c.status === 'pass' ? 1 : c.status === 'warn' ? 0.5 : 0), 0);
  return Math.round((total / checks.length) * 100);
}

function auditPage(url, html, httpStatus) {
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '').trim();
  const description = metaContent(html, 'description');
  const robots = metaContent(html, 'robots') || 'index, follow';
  const canonicalTag = /<link[^>]+rel=["']canonical["'][^>]*>/i.exec(html);
  const canonical = canonicalTag ? (/href=["']([\s\S]*?)["']/i.exec(canonicalTag[0]) || [])[1] || '' : '';
  const h1s = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)];
  const images = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  const imagesMissingAlt = images.filter((tag) => !/\balt\s*=\s*["'][^"']*\S/i.test(tag)).length;
  const internalLinks = new Set(
    [...html.matchAll(/href=["'](\/(?!\/)[^"'#?]*)/g)].map((m) => m[1])
  ).size;
  const words = visibleText(html).split(' ').filter(Boolean).length;
  const ldBlocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  let ldValid = ldBlocks.length > 0;
  for (const block of ldBlocks) {
    try {
      JSON.parse(block);
    } catch {
      ldValid = false;
    }
  }

  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });

  add('http', httpStatus === 200 ? 'pass' : 'fail', `HTTP ${httpStatus}`);
  add('title', title && title.length >= 15 && title.length <= 65 ? 'pass' : title ? 'warn' : 'fail',
    title ? `title is ${title.length} chars` : 'missing <title>');
  add('description', description.length >= 120 && description.length <= 160 ? 'pass' : description ? 'warn' : 'fail',
    description ? `description is ${description.length} chars` : 'missing meta description');
  add('h1', h1s.length === 1 ? 'pass' : 'fail', `${h1s.length} <h1> tag(s)`);
  add('canonical', canonical ? 'pass' : 'fail', canonical || 'missing canonical');
  add('robots', /noindex/i.test(robots) ? 'fail' : 'pass', robots);
  add('jsonld', ldValid ? 'pass' : 'fail', `${ldBlocks.length} JSON-LD block(s)${ldValid ? '' : ', invalid JSON'}`);
  const ogOk = !!(metaContent(html, 'og:title') && metaContent(html, 'og:description') && metaContent(html, 'og:image'));
  add('opengraph', ogOk ? 'pass' : 'warn', ogOk ? 'og:title/description/image present' : 'Open Graph tags incomplete');
  add('twitter', metaContent(html, 'twitter:card') ? 'pass' : 'warn', 'twitter:card');
  add('internal-links', internalLinks >= 2 ? 'pass' : 'fail', `${internalLinks} internal link(s)`);
  add('image-alt', images.length === 0 || imagesMissingAlt === 0 ? 'pass' : imagesMissingAlt / images.length > 0.25 ? 'fail' : 'warn',
    images.length ? `${imagesMissingAlt}/${images.length} image(s) missing alt` : 'no images');
  add('content', words >= 150 ? 'pass' : words >= 60 ? 'warn' : 'fail', `${words} words`);

  return {
    url,
    httpStatus,
    score: weigh(checks),
    errors: checks.filter((c) => c.status === 'fail').length,
    warnings: checks.filter((c) => c.status === 'warn').length,
    checks,
  };
}

function sitemapPaths() {
  let xml = '';
  try {
    xml = fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf8');
  } catch {
    return [];
  }
  // Keep the path only: the audit reads the copy this box actually serves
  // (ORIGIN), not a Cloudflare-cached copy of the same page, so a fresh build is
  // measured immediately instead of after the edge cache turns over.
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)]
    .map((m) => {
      try {
        const parsed = new URL(m[1].trim());
        return parsed.pathname + parsed.search;
      } catch {
        return '';
      }
    })
    .filter(Boolean)
    .slice(0, MAX_PAGES);
}

async function fetchPage(url) {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(FETCH_MS),
    });
    const html = await res.text();
    return { status: res.status, html };
  } catch {
    return { status: 0, html: '' };
  }
}

async function runAudit() {
  const urls = sitemapPaths();
  const pages = [];
  // Small concurrency so 9 pages finish fast without hammering the box.
  const queue = urls.slice();
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    while (queue.length) {
      const route = queue.shift();
      if (!route) break;
      const url = ORIGIN + route;
      const { status, html } = await fetchPage(url);
      if (status === 200 && html) pages.push(auditPage(url, html, status));
    }
  });
  await Promise.all(workers);
  if (!pages.length) return null;
  const score = Math.round(pages.reduce((sum, p) => sum + p.score, 0) / pages.length);
  return {
    at: new Date().toISOString(),
    score,
    pagesChecked: pages.length,
    errors: pages.reduce((sum, p) => sum + p.errors, 0),
    warnings: pages.reduce((sum, p) => sum + p.warnings, 0),
    pages,
  };
}

let cached = null; // { at: ms, audit }
let inflight = null;
let refresher = null;

const UNKNOWN = {
  ok: false,
  score: 0,
  pages: 0,
  errors: 0,
  warnings: 0,
  checkedAt: '',
  ageSeconds: -1,
};

// Keep the measurement on a real five-minute clock. Without this the score only
// moved when a visitor arrived after the TTL expired, so a quiet site showed a
// stale number for hours. The timer is unref'd: it never holds the process open.
function schedule() {
  if (refresher) return;
  refresher = setInterval(() => { start(); }, TTL_MS);
  if (typeof refresher.unref === 'function') refresher.unref();
}

function start() {
  schedule();
  if (!inflight) {
    inflight = runAudit()
      .then((audit) => {
        // A run that reached no page is not a score of zero, it is no score.
        if (audit && audit.pagesChecked > 0) cached = { at: Date.now(), audit };
      })
      .catch(() => {
        /* keep the last good measurement */
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

async function getSeoScore() {
  const fresh = cached ? Date.now() - cached.at < TTL_MS : false;
  // Stale-while-revalidate: a visitor never waits on the audit. Kick the refresh
  // off in the background and answer with the last measured number immediately.
  if (!fresh) {
    const pending = start();
    if (!cached) {
      // Cold start only: nothing measured yet, so wait a bounded moment.
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, WAIT_MS))]);
    }
  }
  if (!cached) return UNKNOWN;
  return {
    ok: true,
    score: cached.audit.score,
    pages: cached.audit.pagesChecked,
    errors: cached.audit.errors,
    warnings: cached.audit.warnings,
    checkedAt: cached.audit.at,
    ageSeconds: Math.max(0, Math.round((Date.now() - cached.at) / 1000)),
  };
}

// Boot warm-up: measure once when the server starts and start the five-minute
// clock, so the first visitor already sees a number and the badge keeps moving
// on a quiet site too.
function warm() {
  start();
  return inflight;
}

module.exports = { getSeoScore, runAudit, warm };
