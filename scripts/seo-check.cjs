#!/usr/bin/env node
// seo-check.cjs — enforces the standing "SEO layout is kept" rule (AGENTS.md)
// against a built site. The contract itself is docs/SEO-LAYOUT.md.
//
// Run after `npm run build`:  npm run seo:check
//
// Checks every URL registered in src/pages/sitemap.xml.ts:
//   - dist/<route>/index.html exists and is the page, not the SPA fallback
//   - exactly one <h1>, one <link rel="canonical">, one JSON-LD block
//   - <title> present; meta description 120-160 chars
//   - breadcrumb nav with 🏠 Home link
//   - at least two internal links out
//   - no <meta name="robots" content="noindex">
//   - listed in dist/sitemap.xml
//   - linked from / (two-click reachability)
// It also fails if an owner surface or noindex path leaked into the sitemap.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// --dist <dir> lets build:update gate dist-next BEFORE anything is published.
const distFlag = process.argv.indexOf('--dist');
const DIST = distFlag > 0 && process.argv[distFlag + 1]
  ? path.resolve(ROOT, process.argv[distFlag + 1])
  : path.join(ROOT, 'dist');
const SITEMAP_SRC = path.join(ROOT, 'src/pages/sitemap.xml.ts');

const OWNER_OR_NOINDEX = [
  '/admin', '/dashboard', '/hakterm', '/terminal', '/hack',
  '/labs', '/passkey', '/portal', '/api',
];

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

if (!fs.existsSync(DIST)) fail('dist/ missing — run `npm run build` first.');
if (!fs.existsSync(SITEMAP_SRC)) fail(`missing ${path.relative(ROOT, SITEMAP_SRC)}`);

// PAGES is a literal array in the sitemap route; read the paths from source so
// the registry stays the single list of indexable URLs.
const sitemapSrc = fs.readFileSync(SITEMAP_SRC, 'utf8');
const pages = [...sitemapSrc.matchAll(/\{\s*path:\s*'([^']+)'/g)].map((m) => m[1]);
if (!pages.length) fail('no PAGES entries found in src/pages/sitemap.xml.ts');

const sitemapXml = fs.existsSync(path.join(DIST, 'sitemap.xml'))
  ? fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf8')
  : '';
const homeHtml = fs.existsSync(path.join(DIST, 'index.html'))
  ? fs.readFileSync(path.join(DIST, 'index.html'), 'utf8')
  : '';

const problems = [];
const notes = [];

function fileFor(route) {
  return route === '/'
    ? path.join(DIST, 'index.html')
    : path.join(DIST, route.replace(/^\/|\/$/g, ''), 'index.html');
}

function count(html, re) {
  const m = html.match(re);
  return m ? m.length : 0;
}

for (const route of pages) {
  const file = fileFor(route);
  const tag = route;
  if (!fs.existsSync(file)) {
    problems.push(`${tag} — no built HTML at ${path.relative(ROOT, file)}`);
    continue;
  }
  const html = fs.readFileSync(file, 'utf8');
  const add = (m) => problems.push(`${tag} — ${m}`);

  const h1 = count(html, /<h1[\s>]/gi);
  if (h1 !== 1) add(`expected exactly 1 <h1>, found ${h1}`);

  const canonical = count(html, /rel=["']canonical["']/g);
  if (canonical !== 1) add(`expected exactly 1 canonical link, found ${canonical}`);

  // Layout emits the site graph (Organization + WebSite + SoftwareApplication);
  // a content page may add one page-scoped graph (BreadcrumbList + Article +
  // FAQPage). Anything beyond that — or a second Organization node — is drift.
  const ldBlocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi)].map(
    (m) => m[1]
  );
  if (ldBlocks.length < 1 || ldBlocks.length > 2) {
    add(`expected 1-2 JSON-LD blocks, found ${ldBlocks.length}`);
  }
  // Count only TOP-LEVEL Organization nodes: `author`/`publisher` inside an
  // Article legitimately reference Organization and are not a second site node.
  let orgNodes = 0;
  for (const block of ldBlocks) {
    try {
      const data = JSON.parse(block);
      const nodes = Array.isArray(data['@graph']) ? data['@graph'] : [data];
      orgNodes += nodes.filter((n) => n && n['@type'] === 'Organization').length;
    } catch {
      add('JSON-LD block does not parse as JSON');
    }
  }
  if (orgNodes > 1) add(`top-level Organization node repeated ${orgNodes} times`);

  const title = (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1];
  if (!title || !title.trim()) add('missing <title>');

  // Capture up to the matching quote only — a description containing an
  // apostrophe ("what's") must not be cut short by the character class.
  const desc =
    (html.match(/<meta[^>]+name="description"[^>]*content="([^"]*)"/i) ||
      html.match(/<meta[^>]+content="([^"]*)"[^>]*name="description"/i) ||
      html.match(/<meta[^>]+name='description'[^>]*content='([^']*)'/i) ||
      html.match(/<meta[^>]+content='([^']*)'[^>]*name='description'/i) ||
      [])[1];
  if (desc == null) {
    add('missing meta description');
  } else {
    const len = desc.trim().length;
    if (len < 120) add(`meta description is ${len} chars (needs 120-160)`);
    if (len > 160) add(`meta description is ${len} chars (needs 120-160)`);
  }

  // The homepage is the breadcrumb root; every other page opens <main> with one.
  if (route !== '/' && (!/🏠/.test(html) || !/<a[^>]+href=["']\/["'][^>]*>[^<]*Home/i.test(html))) {
    add('missing breadcrumb (🏠 Home link)');
  }

  if (/<meta[^>]+name=["']robots["'][^>]*noindex/i.test(html)) {
    add('carries noindex but is in the sitemap');
  }

  const internal = new Set(
    [...html.matchAll(/href=["'](\/(?!\/)[^"'#?]*)/g)].map((m) => m[1])
  );
  if (internal.size < 2) add(`only ${internal.size} internal link(s); needs 2+`);

  if (!sitemapXml.includes(`<loc>https://haksterai.com${route}</loc>`)) {
    add('missing from dist/sitemap.xml');
  }

  if (route !== '/' && homeHtml && !homeHtml.includes(`href="${route}"`)) {
    add('not linked from / (two-click reachability)');
  }

  if (!/<details[\s>]/i.test(html)) {
    notes.push(`${tag} — no <details> FAQ (fine on utility pages, required on content pages)`);
  }
}

// Nothing that is owner-only or noindex may appear in the published sitemap.
for (const bad of OWNER_OR_NOINDEX) {
  const re = new RegExp(`<loc>https://haksterai\\.com${bad}(/|</loc>)`);
  if (re.test(sitemapXml)) problems.push(`sitemap.xml — owner/noindex path ${bad} listed`);
}

const width = Math.max(...pages.map((p) => p.length));
console.log(`SEO layout check — ${pages.length} indexable pages\n`);
console.log(`  ${'PAGE'.padEnd(width)}  RESULT`);
for (const route of pages) {
  const bad = problems.filter((p) => p.startsWith(`${route} — `));
  console.log(`  ${route.padEnd(width)}  ${bad.length ? `FAIL (${bad.length})` : 'ok'}`);
}
if (notes.length) {
  console.log('');
  for (const n of notes) console.log(`  note: ${n}`);
}
if (problems.length) {
  console.log('\nFAILURES');
  for (const p of problems) console.log(`  ✗ ${p}`);
  console.log(`\n${problems.length} problem(s). Contract: docs/SEO-LAYOUT.md`);
  process.exit(1);
}
console.log('\nAll checks passed — layout contract intact.');
