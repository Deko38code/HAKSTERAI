#!/usr/bin/env node
'use strict';
/*
 * miniapps-btc-bots.cjs — keep a list of BTC / crypto trading bots (AI miniapps)
 * found on miniapps.ai, and report which ones are NEW since the last run.
 *
 * Read-only over public pages. No keys, no signing, no orders.
 *
 * SOURCE   https://miniapps.ai (miniappsai.co CNAMEs here) — sitemap index →
 *          0-sitemap.xml / 1-sitemap.xml, then the app page's <title> +
 *          <meta name="description">.
 * FILTER   slug matches a crypto/trading lexicon, minus known noise words
 *          (marketing / satellite / quantum-physics …). Landing pages titled
 *          "Free AI mini apps · miniapps.ai" are dropped — they are tag pages.
 * DISCOVER the sitemap slugs above, THEN a second pass over every fetched page's
 *          Nuxt payload, which also lists related apps — this catches bots whose
 *          own slug never matches the lexicon (e.g. "--7222" Bitcoin Opportunity
 *          Hunter, "spotpilot-"). Payload apps are kept only when they classify.
 * CLASSIFY BTC (bitcoin/btc) → TRADING (trade/signal/scalp/futures/scanner/…)
 *          → CRYPTO. Anything else is discarded.
 *
 * CATEGORY every row carries the SAME category its Miniforge card uses (read-only
 *          from the gallery DB, falling back to finance-business per kind), so the
 *          list and the cards can never disagree.
 *
 * Writes ONLY  server/data/btc-bots-list.json  and  outputs/btc-bots-<date>.md.
 * The JSON is append-merge by slug: firstSeen is preserved forever, lastSeen and
 * the title/desc are refreshed, so a rerun answers "what's new" honestly.
 *
 *   node scripts/miniapps-btc-bots.cjs             fetch, merge, write, report new
 *   node scripts/miniapps-btc-bots.cjs --dry-run   print, write nothing
 *   node scripts/miniapps-btc-bots.cjs --json      machine output only
 *   node scripts/miniapps-btc-bots.cjs --concurrency 4
 *   node scripts/miniapps-btc-bots.cjs --category-only  re-stamp categories, no network
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'outputs');
const DATA_FILE = path.join(ROOT, 'server', 'data', 'btc-bots-list.json');
const SITE = 'https://miniapps.ai';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const JSON_ONLY = args.includes('--json');
const CI = args.indexOf('--concurrency');
const CONCURRENCY = CI !== -1 ? Math.max(1, Math.min(8, Number(args[CI + 1]) || 4)) : 4;
const CATEGORY_ONLY = args.includes('--category-only');

// ── Category ─────────────────────────────────────────────────────────────────
// A bot's category is the one its Miniforge card uses, so the list and the
// gallery cannot drift apart. The card row is the source of truth (read-only,
// never written); with no gallery on the box, the importer's own fallback rule
// applies. All three kinds are finance, which is where the cards put them.
const MINIFORGE_DB = process.env.MINIFORGE_DB || '/home/ghost/miniforge/db/miniforge.db';
const CATEGORY_BY_KIND = { BTC: 'finance-business', TRADING: 'finance-business', CRYPTO: 'finance-business' };
// Some older gallery cards store the display label ("💰 Finance & Business")
// instead of the filter slug, which makes /api/categories show two chips for
// one category. The list is normalised to the slug so one category reads as
// one; the card rows themselves are left exactly as they are.
const CATEGORY_ALIASES = {
  '💰 Finance & Business': 'finance-business',
  '🤖 Character.AI': 'character-ai',
  '🎮 Gaming': 'gaming',
  '🔬 Science & Technology': 'science-technology',
  '🎭 Entertainment': 'entertainment',
  '📚 Writing & Literature': 'writing-literature',
  '🌱 Personal Development': 'productivity',
  '💻 Programming': 'programming',
  '🎓 Education': 'education',
  '⏰ Productivity': 'productivity',
  '💬 Social Media': 'social-media',
  '💊 Health': 'health',
  '📸 Photography': 'creative',
};
function normaliseCategory(c) {
  if (!c) return c;
  return CATEGORY_ALIASES[String(c).trim()] || c;
}
function categoryFor(slug, kind, cardMap) {
  const card = cardMap && cardMap.get(slug);
  return normaliseCategory(card) || CATEGORY_BY_KIND[kind] || 'finance-business';
}
function readCardCategories() {
  const map = new Map();
  try {
    if (!fs.existsSync(MINIFORGE_DB)) return map;
    let Database;
    try { Database = require('better-sqlite3'); }
    catch { Database = require(path.join(path.dirname(MINIFORGE_DB), '..', 'node_modules', 'better-sqlite3')); }
    const db = new Database(MINIFORGE_DB, { readonly: true, fileMustExist: true });
    for (const r of db.prepare('SELECT slug, category FROM apps WHERE miniapps_source_id IS NOT NULL').all()) {
      if (r.slug && r.category) map.set(r.slug, r.category);
    }
    db.close();
  } catch { /* no gallery reachable — categoryFor falls back per kind */ }
  return map;
}

// Strong crypto / trading lexicon. Broad on purpose, then classified by the
// page's own words; noise words below remove the obvious false positives.
const SLUG_KEEP = /(btc|bitcoin|satoshi|\bsats?\b|crypto|cryptocurrenc|altcoin|memecoin|coin|token|defi|dex|swap|stake|staking|yield|whale|sniper|scalp|futures|perp|arbitrage|signal|trading|trade|trader|forex|ohlcv|candlestick|chart|quant|binance|kucoin|bybit|mexc|okx|coinbase|bingx|bitget|gate\.io|blockchain|hashrate|mining|miner|lightning|halving|solana|ethereum|sol\b|eth\b|portfolio)/i;
const SLUG_DROP = /(marketing|social|investigat|research|satellite|satan|aether|quantum-(physics|mechanics|computing|chef|canvas|code|drive|lab|matrix|paradox|state|terminal|agi|frequency|reader|apprendre)|satb|satisf|satori|pokedex|superpower|pumpkin|roleplay|conversation|sci|stock-car|signal-(switch|shield|earth|live-tv|bloom|atlas|reader|check)|ethn|ethos|etherline|ethan|ethic|dexter|dexify|dexcloud|sales|commission|gta|cheat)/i;
const LANDING = /Free AI mini apps · miniapps\.ai/i;

function get(url, opts = {}) {
  return fetch(url, {
    headers: { 'user-agent': UA, accept: opts.accept || 'text/html' },
    signal: AbortSignal.timeout(opts.timeout || 20000),
    redirect: 'follow',
  });
}

async function mapSitemapUrls() {
  const idx = await get(`${SITE}/sitemap_index.xml`, { accept: 'application/xml' });
  if (!idx.ok) throw new Error(`sitemap_index HTTP ${idx.status}`);
  const xml = await idx.text();
  const maps = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const urls = new Set();
  for (const m of maps) {
    const r = await get(m, { accept: 'application/xml' });
    if (!r.ok) continue;
    const t = await r.text();
    for (const mm of t.matchAll(/<loc>([^<]+)<\/loc>/g)) urls.add(mm[1]);
  }
  return [...urls];
}

function decode(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

// A page only counts when it names an actual crypto/market subject. A bare
// "chart", "signal" or "scalp" is not enough — that is how a dental chart and a
// hair-care app end up in a trading list.
const STRONG = /\b(bitcoin|btc|satoshi|sats|crypto|cryptocurrenc(?:y|ies)|altcoin|memecoin|defi|forex|binance|bingx|bybit|okx|kucoin|coinbase|deriv|futures|solana|ethereum|staking|whale|ohlcv|candlestick)\b|trading bot|trade bot|trading signal|signal bot|price action|trading system|paper trading/i;
const MARKET = /trad|signal|scalp|chart|scanner|quant|arbitrage|portfolio|analysis/i;
const GAME = /\b(tycoon|clicker|idle game|tap game|roleplay|rpg)\b/i;

function classify(title, desc) {
  const t = `${title} ${desc}`.toLowerCase();
  if (GAME.test(title)) return null;
  if (/\bbitcoin\b|\bbtc\b|\bsatoshi\b/.test(t)) return 'BTC';
  if (!STRONG.test(t)) return null;
  return MARKET.test(t) ? 'TRADING' : 'CRYPTO';
}

// The Nuxt payload on every app page also lists RELATED apps as a devalue-encoded
// array of {slug,title,description} refs. Harvesting it catches apps whose own slug
// never matches the lexicon — e.g. "--7222" (Bitcoin Opportunity Hunter) and
// "spotpilot-". Without this pass those bots are invisible to the sitemap filter.
function parseAppsFromPayload(html) {
  const out = [];
  try {
    const m = html.match(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return out;
    const arr = JSON.parse(m[1]);
    if (!Array.isArray(arr)) return out;
    const ref = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < arr.length && typeof arr[v] !== 'object')
      ? arr[v] : (typeof v === 'string' ? v : '');
    for (const e of arr) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (e.slug === undefined || e.title === undefined || e.description === undefined) continue;
      const slug = ref(e.slug), title = ref(e.title), desc = ref(e.description);
      if (slug && title) out.push({ slug, title, desc });
    }
  } catch { /* a page without a parsable payload contributes nothing */ }
  return out;
}

async function fetchApp(url) {
  try {
    const r = await get(url);
    if (r.status === 429) { await sleep(2200); return fetchApp(url); }
    const t = await r.text();
    const related = parseAppsFromPayload(t);
    const title = decode((t.match(/<title>([^<]*)<\/title>/) || [])[1] || '').replace(/ · Free AI (Miniapp|Chatbot|App)$/i, '');
    const desc = decode((t.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '')
      .replace(/ Try this and more free AI and ChatGPT tools and chatbots on miniapps\.ai!$/i, '');
    if (r.status !== 200 || !title || LANDING.test(title)) return { app: null, related };
    const kind = classify(title, desc);
    if (!kind) return { app: null, related };
    return { app: { slug: url.split('/').pop(), url, title, desc, kind, status: r.status }, related };
  } catch (e) {
    return { app: null, related: [] };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeOutputs(list, now) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2) + '\n');
  const { text, byKind, byCategory } = renderMarkdown(list, now);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const md = path.join(OUT_DIR, `btc-bots-${now.slice(0, 10)}.md`);
  fs.writeFileSync(md, text);
  return { md, byKind, byCategory };
}

function renderMarkdown(list, now) {
  const byKind = {}, byCategory = {};
  for (const x of list) {
    byKind[x.kind] = (byKind[x.kind] || 0) + 1;
    const c = x.category || 'uncategorised';
    byCategory[c] = (byCategory[c] || 0) + 1;
  }
  const lines = [
    `# BTC / crypto bots on miniapps.ai — ${now.slice(0, 10)}`,
    '',
    `Source: ${SITE} (miniappsai.co). ${list.length} live bots. Each category is the same one its Miniforge card carries.`,
    '',
  ];
  for (const k of ['BTC', 'TRADING', 'CRYPTO']) {
    lines.push(`## ${k} (${byKind[k] || 0})`, '');
    for (const x of list.filter((y) => y.kind === k)) {
      lines.push(`- **${x.title}** \`${x.category || 'uncategorised'}\` — ${x.desc}`, `  ${x.url}`);
    }
    lines.push('');
  }
  return { text: lines.join('\n'), byKind, byCategory };
}

async function run() {
  if (CATEGORY_ONLY) {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
    catch { console.error(`no list at ${path.relative(ROOT, DATA_FILE)}`); process.exit(1); }
    const cardMap = readCardCategories();
    for (const r of list) r.category = categoryFor(r.slug, r.kind, cardMap);
    list.sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
    const now = new Date().toISOString();
    const { md, byCategory } = writeOutputs(list, now);
    console.log(`categories stamped from ${cardMap.size} card(s):`);
    for (const [c, n] of Object.entries(byCategory).sort((a, b) => b[1] - a[1])) console.log(`  ${c}: ${n}`);
    console.log(`\nwrote ${path.relative(ROOT, DATA_FILE)} and ${path.relative(ROOT, md)}`);
    return { total: list.length, byCategory };
  }

  const all = await mapSitemapUrls();
  const slugs = all
    .filter((u) => !u.includes('/feed/') && !u.includes('/search'))
    .filter((u) => SLUG_KEEP.test(u) && !SLUG_DROP.test(u));
  const queue = [...new Set(slugs)];
  const found = [];
  const relatedMap = new Map();
  let i = 0;
  async function worker() {
    while (i < queue.length) {
      const url = queue[i++];
      const r = await fetchApp(url);
      if (r.app) found.push(r.app);
      for (const a of r.related) if (!relatedMap.has(a.slug)) relatedMap.set(a.slug, a);
      await sleep(350 + Math.floor(Math.random() * 250));
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Second pass: related-app entries discovered inside page payloads. These are real
  // apps the sitemap-slug lexicon cannot see; keep only the crypto/trading ones.
  const foundSlugs = new Set(found.map((x) => x.slug));
  for (const a of relatedMap.values()) {
    if (foundSlugs.has(a.slug)) continue;
    const kind = classify(a.title, a.desc);
    if (!kind) continue;
    found.push({ slug: a.slug, url: `${SITE}/${a.slug}`, title: a.title, desc: a.desc, kind, status: 200 });
    foundSlugs.add(a.slug);
  }

  // Merge into the canonical list, keyed by slug. firstSeen never moves.
  const now = new Date().toISOString();
  let list = [];
  if (fs.existsSync(DATA_FILE)) {
    try { list = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { list = []; }
  }
  const bySlug = new Map(list.map((x) => [x.slug, x]));
  const cardMap = readCardCategories();
  const added = [];
  for (const x of found) {
    const cat = categoryFor(x.slug, x.kind, cardMap);
    const prev = bySlug.get(x.slug);
    if (prev) { prev.lastSeen = now; prev.title = x.title; prev.desc = x.desc; prev.kind = x.kind; prev.category = cat; }
    else {
      const row = { slug: x.slug, url: x.url, title: x.title, desc: x.desc, kind: x.kind, category: cat, source: 'miniapps.ai', firstSeen: now, lastSeen: now };
      list.push(row); bySlug.set(x.slug, row); added.push(row);
    }
  }
  // Any row kept from an older run still gets a category on this pass.
  for (const r of list) if (!r.category) r.category = categoryFor(r.slug, r.kind, cardMap);
  list.sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));

  const summary = {
    scanned: queue.length,
    live: found.length,
    total: list.length,
    byKind: list.reduce((acc, x) => ((acc[x.kind] = (acc[x.kind] || 0) + 1), acc), {}),
    byCategory: list.reduce((acc, x) => ((acc[x.category] = (acc[x.category] || 0) + 1), acc), {}),
    new: added.map((x) => ({ slug: x.slug, title: x.title, kind: x.kind })),
    at: now,
  };

  if (JSON_ONLY) { console.log(JSON.stringify({ summary, list }, null, 2)); return summary; }

  console.log(`miniapps.ai BTC/crypto bots — scanned ${summary.scanned}, live ${summary.live}, list ${summary.total}`);
  for (const k of ['BTC', 'TRADING', 'CRYPTO']) console.log(`  ${k}: ${summary.byKind[k] || 0}`);
  console.log(`  categories: ${Object.entries(summary.byCategory).map(([c, n]) => `${c} ${n}`).join(' · ')}`);
  console.log(`NEW since last run: ${added.length}`);
  for (const a of added) console.log(`  + [${a.kind}] ${a.title}  (${SITE}/${a.slug})`);

  if (DRY) { console.log('\n(--dry-run: nothing written)'); return summary; }

  const { md } = writeOutputs(list, now);
  console.log(`\nwrote ${path.relative(ROOT, DATA_FILE)} and ${path.relative(ROOT, md)}`);
  return summary;
}

run().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
