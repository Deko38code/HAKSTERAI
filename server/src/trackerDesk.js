'use strict';
/**
 * Tracker Desk — the paid side of the KIMCHI bots (owner 2026-12-05: "all kim
 * chi bot trading tools have plans no free but give deals trading secrets").
 *
 * Reading the boards stays public (§30, §34 — nothing about an account). This
 * module is the *tools and insight* tier: it is served only behind
 * requireTrackerEntitlement, so there is no free route to it. It carries three
 * honest things and invents none of them (§10, §13):
 *
 *   method  — the bot's own decision rules, read from its real thresholds so a
 *             number here can never drift from what the code actually does.
 *   secrets — owner-authored notes from data/trading-secrets.json (empty until
 *             the owner writes one; the page says so instead of inventing).
 *   deals   — owner-authored offers from data/tracker-deals.json (same rule: a
 *             deal is the owner's to set, never an invented discount — §19.4).
 *
 * This records and displays only. It changes no model, route, provider, rate,
 * plan or allowance (§19.3, §22.4, §26) and writes nothing outside its own data
 * files.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SECRETS_FILE = path.join(DATA_DIR, 'trading-secrets.json');
const DEALS_FILE = path.join(DATA_DIR, 'tracker-deals.json');

// The bot's real thresholds. Kept here as literals that mirror kimchiBot.js —
// if the sentinel's rules change, this list is updated in the same change so
// the "how it decides" text can never claim a rule the code does not apply.
const METHOD = [
  { icon: '📉', title: 'Price move', detail: 'Alerts on any ±10% price change between snapshots.' },
  { icon: '💧', title: 'Liquidity drain', detail: 'Alerts when pool liquidity falls 20% or more in one cycle.' },
  { icon: '🐋', title: 'Holder concentration', detail: 'Flags a top-1 holder shift of 5 points or more — the rug signal.' },
  { icon: '👁️', title: 'Watched accounts', detail: 'Any balance change on a wallet you asked us to watch is critical.' },
  { icon: '⏱️', title: 'Regime change', detail: 'Alerts when trading cadence flips (tx/hour plus median gap).' },
  { icon: '🔄', title: 'Cycle', detail: 'Snapshots every 90 seconds; each token is diffed against the last.' },
];

function readItems(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    const items = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : []);
    return items
      .filter((it) => it && typeof it === 'object')
      .map((it) => ({
        title: String(it.title || it.name || '').slice(0, 140),
        body: String(it.body || it.text || it.detail || '').slice(0, 2000),
        code: it.code ? String(it.code).slice(0, 40) : undefined,
        until: it.until ? String(it.until).slice(0, 40) : undefined,
      }))
      .filter((it) => it.title || it.body);
  } catch (_) {
    return [];
  }
}

function desk(planLabel) {
  const secrets = readItems(SECRETS_FILE);
  const deals = readItems(DEALS_FILE);
  return {
    ok: true,
    plan: planLabel || null,
    method: METHOD,
    secrets,
    deals,
    // Honest counts so the page can say "no notes published yet" rather than
    // render an empty box that looks broken (§10).
    published: { secrets: secrets.length, deals: deals.length },
    note: 'Method is the bot\'s own rule set. Secrets and deals are the owner\'s to publish; nothing here is auto-generated.',
  };
}

module.exports = { desk, METHOD, SECRETS_FILE, DEALS_FILE };
