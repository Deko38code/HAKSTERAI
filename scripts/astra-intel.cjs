#!/usr/bin/env node
'use strict';
/*
 * astra-intel.cjs — public-data dossier on the "Astra" BTC trading-bot family.
 *
 * Read-only over public pages. No logins, no API keys, no order placement, no touching
 * anyone's account. It scrapes marketing copy + public client bundles and re-verifies
 * every claim probe on each run, so the pack cannot silently rot.
 *
 * What agents get:
 *   outputs/astra-btc-<date>.md             human/agent dossier (comparison + playbook)
 *   server/data/btc-harvest/astra-bots.json machine pack, one object per product
 *   server/data/btc-harvest/items.jsonl     kind:"astra-product" lines (previous astra lines replaced)
 *   server/data/btc-harvest/runs.jsonl      one run record
 *
 *   node scripts/astra-intel.cjs              full run, write everything
 *   node scripts/astra-intel.cjs --dry-run    fetch + verify, write nothing
 *   node scripts/astra-intel.cjs --json       machine output only
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'outputs');
const DATA_DIR = path.join(ROOT, 'server', 'data', 'btc-harvest');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const JSON_ONLY = args.includes('--json');

async function get(url, timeout = 25000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      redirect: 'follow',
      headers: { 'user-agent': UA, accept: 'text/html,application/javascript,*/*' },
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, url: res.url, text };
  } catch (e) {
    return { ok: false, status: 0, url, text: '', error: e.name === 'AbortError' ? 'timeout' : String(e.message || e) };
  } finally {
    clearTimeout(t);
  }
}

// ── text extraction ───────────────────────────────────────────────────────────
function htmlText(html) {
  return String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&[a-z]+;/gi, ' ')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
}

// React SPAs keep their copy in the JS bundle, so the bundle text is part of the haystack.
// Quote-pairing extraction drops strings whenever a delimiter nests, so probe against the
// raw bundle instead — it is the same evidence, just without the lossy step.
async function scrapeSource(src) {
  const page = await get(src.url);
  const parts = [{ part: 'page', ok: page.ok, status: page.status, bytes: page.text.length }];
  let hay = page.text ? htmlText(page.text) : '';

  const bundleRe = /<script[^>]+src="([^"]+\.js[^"]*)"/i;
  const bm = page.text && page.text.match(bundleRe);
  if (bm) {
    const bUrl = new URL(bm[1], src.url).href;
    const b = await get(bUrl, 35000);
    parts.push({ part: 'bundle', url: bUrl, ok: b.ok, status: b.status, bytes: b.text.length });
    if (b.ok) hay += ' | ' + b.text;
  }
  return { hay: hay.toLowerCase(), parts, error: page.error || null };
}

// ── curated catalogue (facts read off the live pages/bundles on 2026-12-21) ────
// `probes` are literal phrases that must still be found for the claim to count as live.
const PRODUCTS = [
  {
    id: 'astra-trading',
    name: 'Astra Trading',
    url: 'https://www.astra-bot.tech/',
    role: 'Automated bot behind a vendor-hosted web dashboard (Vite/React SPA).',
    custody: 'Exchange API key + secret are entered into the vendor app and posted to its backend; keys are server-side, not local.',
    exchanges: ['BingX', 'Bitget'],
    strategies: ['Grid', 'Martingale (optional toggle, off by default)', 'Scalping', 'Swing'],
    pricing: 'No price published on the landing page; registration/affiliate flow, partner signup links for BingX and Bitget.',
    performanceClaims: ['+12.5% avg monthly', '+18.3% avg monthly', 'Monthly Return'],
    probes: ['grid step', 'spot bot', 'api key saved', 'botsettings'],
    tech: {
      frontend: 'Vite + React + Redux + Chart.js',
      backend: 'http://151.106.113.44:5000 (hardcoded in the client bundle)',
      apiSurface: [
        'POST /api/user/<uid>/api_keys',
        'GET  /api/user/<uid>/api_balance/<exchange>',
        'GET  /api/<uid>/statements',
        'POST /api/admin/login, /api/admin/verify-email-otp, /api/admin/verify-google-otp',
        'GET  /api/btc_price, /api/announcements, /api/acquisition-stats',
      ],
    },
    redFlags: [
      'Publishes "average monthly return" figures — no verifiable track record behind them.',
      'Martingale sizing is available; it deepens losses by design when a move keeps going against you.',
      'API secrets live on the vendor backend, which is the opposite of the local/trade-only model the rest of this niche markets.',
      'Registration runs through exchange affiliate links (partner.bitget.com, bingx.com/partner).',
    ],
    verdict: 'Highest-risk member of the family: return promises + server-side keys + martingale.',
  },
  {
    id: 'astra-ai',
    name: 'Astra AI',
    url: 'https://astrai.fun/',
    role: 'Browser-extension bot that trades your exchange account for you.',
    custody: 'Trade-only API keys held encrypted by the vendor (claims AES-256 at rest); funds stay on the exchange.',
    exchanges: ['Binance', 'Coinbase', 'Kraken'],
    strategies: ['Grid Trading', 'Momentum Scalper', 'DCA', 'Custom logic via SDK'],
    pricing: 'Free Starter (1 active bot) → Pro $50/mo → Enterprise.',
    performanceClaims: ['sub-10ms execution', 'testimonial: "3–5% daily" on SOL scalping'],
    probes: ['grid trading', 'momentum scalper', 'aes-256', 'starter plan'],
    tech: {
      frontend: 'Lovable-generated React SPA + Chrome extension',
      backend: 'Supabase project yozosvxsyaqjwkofvpgd.supabase.co — anon key is shipped in the client bundle (public-by-design for that platform, but it means the DB surface is internet-reachable)',
      notes: 'Realtime channels used for bot state; key handling described in-product as read/trade-only.',
    },
    redFlags: [
      'A "3–5% daily" testimonial compounds to absurd annual returns — marketing copy, not a record.',
      'Encrypted-but-vendor-held keys is a weaker model than local execution.',
      'Anon-key Supabase backend exposed in the bundle: any RLS gap becomes a data-leak, not just a bug.',
    ],
    verdict: 'Usable as a reference implementation for grid/scalp logic; do not treat its performance copy as data.',
  },
  {
    id: 'astra-signals',
    name: 'ASTRA AI Trading Assistant',
    url: 'https://app.astra-bot.tech/',
    role: 'Signal / education product. Its own FAQ says it is NOT an automated bot.',
    custody: 'None — the user executes every order on their own exchange.',
    exchanges: ['Any user-side venue (copy names Binance, MEXC, Bybit)'],
    strategies: ['Entry / take-profit / stop-loss trade plans', 'AI indicator crypto signal engine on 9 major coins', 'Gold setups'],
    pricing: '$20/mo, or $16/mo billed annually ($192/yr).',
    performanceClaims: ['"BTC/USDT · BIAS BULLISH 82%"', '"14-Day Profitable Trade Guarantee"'],
    probes: ['automated trading bot', '14-day profitable trade guarantee', 'entry, take-profit'],
    tech: {
      frontend: 'React SPA served from /static/landing/',
      rails: 'Whop paywall (whop.tw), Meta Pixel 1516274315915672, WhatsApp contact +60 18-289 2091',
      routes: '/accounts/login/, /checkout/vip/',
    },
    redFlags: [
      'A refund gated on "your trades were profitable in two weeks" is outcome insurance dressed as a guarantee.',
      '82% confidence is printed with no methodology, sample size, or audited history.',
      'Shares a name family with astra-bot.tech\'s automation product while explicitly denying it is a bot — treat the brands as unrelated until proven otherwise.',
    ],
    verdict: 'Signal service. Useful only as an example of how to present a trade plan; the guarantee is a marketing hook.',
  },
  {
    id: 'astra-ecloudbridge',
    name: 'Astra by eCloudBridge',
    url: 'https://astra.ecloudbridge.com/',
    role: 'Self-hosted bot + local dashboard. Runs on your hardware.',
    custody: 'Local. Trade-only keys, withdrawal permission expected to stay off; nothing "phones home" per trade.',
    exchanges: ['ZebPay', 'Binance', 'more via ccxt adapter layer'],
    strategies: ['9/21 EMA crossover (1h)', 'ML direction probability', 'News-sentiment overlay', 'Portfolio-wide position sizing'],
    pricing: '$200/yr founding license (≈$16.67/mo), unlimited machines you own, 0% profit share.',
    performanceClaims: ['Explicitly refuses to promise returns (states backtests do not guarantee future results)'],
    probes: ['your bot. your keys', 'trade-only api keys', 'kill switch', 'ccxt'],
    riskControls: ['Position cap 8% (majors)', 'Daily loss halt −15%', 'Hard kill switch', 'Audit trail of every bot action'],
    tech: {
      stack: 'ccxt adapters, websocket exchange feeds, local dashboard, cost-aware local model for the AI layer',
      note: 'Most technically specific and least promotional of the five.',
    },
    redFlags: [
      'Single-vendor product with a short public track record.',
      'Thin exchange coverage (ZebPay/Binance) and India-centric pricing (INR framing).',
    ],
    verdict: 'The only member whose architecture matches how a bot should be run. Best model to copy: local execution, trade-only keys, code-enforced caps.',
  },
  {
    id: 'astra-smc',
    name: 'Astra Bot — SMC dashboard',
    url: 'https://astra-ten-eta.vercel.app/',
    role: 'Smart-Money-Concepts analytics + signal routing to your own bot/exchange.',
    custody: 'None directly; it routes signals. Demo trading uses virtual $2,000.',
    exchanges: ['Exchange-ready API routes described, no venue named'],
    strategies: ['BOS / CHOCH detection with recursive validation', 'Order-block mitigation', 'Liquidity sweeps + heatmaps', 'Wyckoff phase detection', 'ATR stops with break-even management', 'Backtesting'],
    pricing: 'Starter $0 → Pro $49/mo → Custom institutional (on-prem, SLA, white-label).',
    performanceClaims: ['82% verified SMC setups', '15ms execution', '99.9% uptime', '200+ pairs', '"Engine v2.4a"'],
    probes: ['order block', 'liquidity', 'wyckoff', 'bos/choch'],
    tech: {
      frontend: 'Static SPA on a personal Vercel deployment (astra-ten-eta)',
      note: 'Marketing site only; the engine is not inspectable and the domain is not a stable production host.',
    },
    redFlags: [
      '"82% verified" with no published sample, period, or drawdown.',
      'Invite-only waitlist plus placeholder Vercel hostname — pre-launch polish, not a shipped product.',
      '99.9% uptime and 15ms latency are infrastructure claims for a system nobody can benchmark.',
    ],
    verdict: 'Best source of SMC vocabulary/concepts for our own agent; unproven as a product.',
  },
];

// Facts that hold across the whole family — the part agents should actually reason with.
const PLAYBOOK = [
  { concept: 'Trend trigger', detail: '9/21 EMA crossover on the 1h, confirmed by a higher-timeframe bias filter.', seenIn: ['astra-ecloudbridge'] },
  { concept: 'Market structure', detail: 'BOS/CHOCH plus order-block mitigation; only trade blocks that have not been swept.', seenIn: ['astra-smc'] },
  { concept: 'Liquidity', detail: 'Map buy-side/sell-side pools across M1–D1; wait for the sweep before entering the reversal.', seenIn: ['astra-smc'] },
  { concept: 'Grid execution', detail: 'Grid step %, grid count, and total capital are coupled — bound grid count by available balance, not by hope.', seenIn: ['astra-trading', 'astra-ai'] },
  { concept: 'Martingale', detail: 'Size up after a loss. It converts a string of small wins into one account-ending loss; keep it off unless the cap is hard-coded.', seenIn: ['astra-trading'] },
  { concept: 'Momentum scalp', detail: 'Short-hold entries on momentum bursts; needs sub-second data and a hard time stop.', seenIn: ['astra-ai'] },
  { concept: 'DCA', detail: 'Fixed-interval accumulation, no signal. Works as a baseline to benchmark the "smart" strategies against.', seenIn: ['astra-ai'] },
  { concept: 'Risk envelope', detail: 'Position cap % of portfolio, daily loss halt %, ATR-based stop, break-even move, and a kill switch enforced in code — never a UI toggle alone.', seenIn: ['astra-ecloudbridge', 'astra-smc'] },
  { concept: 'AI layer', detail: 'ML direction probability + news sentiment feed the signal but are structurally forbidden from overriding caps or the kill switch.', seenIn: ['astra-ecloudbridge'] },
  { concept: 'Auditability', detail: 'Every decision logged in plain language so a trade can be explained after the fact.', seenIn: ['astra-ecloudbridge', 'astra-smc'] },
];

const FAMILY_NOTES = [
  'No verifiable ownership, repo, company registration, or shared infrastructure links any two of these five. Five products, five stacks, five paywalls — the shared name is the only thing they have in common.',
  'Four of five market "trade-only API keys" as the safety story. Two (astra-trading, astra-ai) then hold those keys on vendor infrastructure; only eCloudBridge actually runs locally.',
  'Every performance number in the family is marketing copy. None of the five publishes a signed track record, exchange-exported PnL, or an audited backtest.',
];

// ── run ───────────────────────────────────────────────────────────────────────
function mdEscape(s) { return String(s == null ? '' : s).replace(/\|/g, '\\|'); }

async function main() {
  const ts = Date.now();
  const checkedAt = new Date(ts).toISOString();

  const results = await Promise.all(PRODUCTS.map(async (p) => {
    const scraped = await scrapeSource(p);
    const live = p.probes.map((probe) => ({
      probe,
      live: scraped.hay.includes(probe.toLowerCase()),
    }));
    const matched = live.filter((l) => l.live).length;
    return {
      ...p,
      checkedAt,
      http: scraped.parts[0] ? scraped.parts[0].status : 0,
      fetched: scraped.parts,
      error: scraped.error,
      claimProbes: live,
      probesMatched: `${matched}/${live.length}`,
      reachable: Boolean(scraped.parts[0] && scraped.parts[0].ok),
    };
  }));

  const pack = {
    ts,
    checkedAt,
    family: 'Astra (BTC trading bots / signal products) — five unrelated products sharing a name',
    products: results,
    playbook: PLAYBOOK,
    notes: FAMILY_NOTES,
    caveats: 'Public marketing copy and public client bundles only. No login, no key use, no orders. Claims are vendor-stated unless a probe is marked live.',
  };

  if (JSON_ONLY) { console.log(JSON.stringify(pack, null, 2)); return; }

  // ── markdown dossier
  const L = [];
  L.push(`# Astra BTC trading family — agent intel pack`);
  L.push('');
  L.push(`Checked ${checkedAt}. Public pages and public JS bundles only — no logins, no keys, no orders.`);
  L.push('');
  L.push('> **Bottom line:** five products use the "Astra" name, they are not related to each other, and every');
  L.push('> performance number in the family is vendor marketing. One of them (eCloudBridge) is built the way a');
  L.push('> bot should be. The rest are either vendor-hosted key custody or signal services.');
  L.push('');
  L.push('## Comparison');
  L.push('');
  L.push('| product | what it is | your keys | exchanges | price | live probes |');
  L.push('|---|---|---|---|---|---|');
  const short = (s, n = 72) => { const t = String(s || ''); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };
  for (const p of results) {
    L.push(`| [${mdEscape(p.name)}](${p.url}) | ${mdEscape(short(p.role))} | ${mdEscape(short(p.custody))} | ${mdEscape(p.exchanges.join(', '))} | ${mdEscape(short(p.pricing))} | ${p.probesMatched} |`);
  }
  L.push('');

  for (const p of results) {
    L.push(`## ${p.name}`);
    L.push('');
    L.push(`${p.url} — HTTP ${p.http}${p.reachable ? '' : ' **UNREACHABLE**'} · probes ${p.probesMatched}`);
    L.push('');
    L.push(`- **Role:** ${p.role}`);
    L.push(`- **Key custody:** ${p.custody}`);
    L.push(`- **Exchanges:** ${p.exchanges.join(', ')}`);
    L.push(`- **Strategies:** ${p.strategies.join(' · ')}`);
    L.push(`- **Pricing:** ${p.pricing}`);
    L.push(`- **Performance claims:** ${p.performanceClaims.join(' · ')}`);
    if (p.riskControls) L.push(`- **Risk controls:** ${p.riskControls.join(' · ')}`);
    L.push(`- **Tech footprint:** \`${p.tech.frontend || p.tech.stack || 'n/a'}\`${p.tech.backend ? `; backend \`${p.tech.backend}\`` : ''}`);
    L.push('');
    if (p.tech.apiSurface) {
      L.push('  Public API surface observed in the client bundle:');
      L.push('');
      for (const a of p.tech.apiSurface) L.push(`  - \`${a}\``);
      L.push('');
    }
    L.push('  **Red flags**');
    L.push('');
    for (const r of p.redFlags) L.push(`  - ${r}`);
    L.push('');
    L.push(`  **Assessment:** ${p.verdict}`);
    L.push('');
    L.push('  Claim probes: ' + p.claimProbes.map((c) => `${c.live ? '✅' : '❌'} \`${c.probe}\``).join(' · '));
    L.push('');
  }

  L.push('## Cross-family findings');
  L.push('');
  for (const n of FAMILY_NOTES) L.push(`- ${n}`);
  L.push('');
  L.push('## Strategy playbook (what our agents can actually reuse)');
  L.push('');
  L.push('| concept | rule | seen in |');
  L.push('|---|---|---|');
  for (const s of PLAYBOOK) L.push(`| ${mdEscape(s.concept)} | ${mdEscape(s.detail)} | ${mdEscape(s.seenIn.join(', '))} |`);
  L.push('');
  L.push('## How to use this pack');
  L.push('');
  L.push('- Treat `performanceClaims` as **vendor copy**, never as input features. No number here is a backtest we ran.');
  L.push('- `playbook` is the reusable part: indicator + structure + risk-envelope patterns, with the martingale trap flagged.');
  L.push('- For a bot of ours, copy the eCloudBridge posture (local execution, trade-only keys, code-enforced caps, audit log) and');
  L.push('  the SMC vocabulary, not the return promises.');
  L.push('- Re-run `node scripts/astra-intel.cjs` to re-verify every probe; a claim that drops off its page shows ❌.');
  L.push('');
  L.push('---');
  L.push(`Generated by \`scripts/astra-intel.cjs\` at ${checkedAt}. Public data only.`);
  L.push('');

  const md = L.join('\n');
  console.log(md);

  if (DRY) {
    console.log(`\n[dry-run] ${results.length} products, ${results.reduce((n, p) => n + p.claimProbes.filter((c) => c.live).length, 0)} live probes — nothing written.`);
    return;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });

  const date = checkedAt.slice(0, 10);
  const mdPath = path.join(OUT_DIR, `astra-btc-${date}.md`);
  fs.writeFileSync(mdPath, md);
  fs.writeFileSync(path.join(DATA_DIR, 'astra-bots.json'), JSON.stringify(pack, null, 2) + '\n');

  // items.jsonl — drop our previous astra lines, append the current set (idempotent, no unbounded growth).
  const itemsPath = path.join(DATA_DIR, 'items.jsonl');
  const kept = [];
  if (fs.existsSync(itemsPath)) {
    for (const line of fs.readFileSync(itemsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let rec = null;
      try { rec = JSON.parse(line); } catch { kept.push(line); continue; }
      if (rec && rec.source === 'astra') continue;
      kept.push(line);
    }
  }
  for (const p of results) {
    kept.push(JSON.stringify({
      ts,
      source: 'astra',
      kind: 'astra-product',
      id: p.id,
      name: p.name,
      url: p.url,
      role: p.role,
      custody: p.custody,
      exchanges: p.exchanges,
      strategies: p.strategies,
      pricing: p.pricing,
      performanceClaims: p.performanceClaims,
      redFlags: p.redFlags,
      reachable: p.reachable,
      probesMatched: p.probesMatched,
      checkedAt: p.checkedAt,
    }));
  }
  for (const s of PLAYBOOK) {
    kept.push(JSON.stringify({ ts, source: 'astra', kind: 'astra-playbook', concept: s.concept, detail: s.detail, seenIn: s.seenIn }));
  }
  fs.writeFileSync(itemsPath, kept.join('\n') + '\n');

  const run = {
    ts,
    price: null,
    sources: [{
      name: 'astra',
      status: results.every((p) => p.reachable) ? 'ok' : 'partial',
      items: results.length,
      note: `${results.length} Astra products profiled; probes ${results.map((p) => `${p.id} ${p.probesMatched}`).join(', ')}`,
    }],
  };
  fs.appendFileSync(path.join(DATA_DIR, 'runs.jsonl'), JSON.stringify(run) + '\n');

  console.log(`\nWrote ${path.relative(ROOT, mdPath)}, server/data/btc-harvest/astra-bots.json, items.jsonl (+${results.length + PLAYBOOK.length} lines).`);
}

main().catch((e) => { console.error('astra-intel failed:', (e && e.stack) || e); process.exit(1); });
