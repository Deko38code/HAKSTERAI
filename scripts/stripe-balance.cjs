#!/usr/bin/env node
'use strict';
/**
 * stripe-balance — read the live Stripe account balance from a shell.
 *
 *   node scripts/stripe-balance.cjs              # available + pending, per currency
 *   node scripts/stripe-balance.cjs --payouts    # ...plus the last five payouts
 *   node scripts/stripe-balance.cjs --json       # machine-readable
 *   node scripts/stripe-balance.cjs --env /path/to/.env
 *
 * The key is read in-process from the project's own env file and handed to the
 * Stripe SDK. It is never printed, logged, placed in argv or written anywhere
 * (CLAUDE.md §9, §23, §31, §48) — only the key MODE (live / test) is reported.
 * Read-only: this script calls balance.retrieve() and (with --payouts)
 * payouts.list() and nothing else. It never charges, refunds or moves money.
 *
 * Exit codes: 0 ok · 1 no key / API error · 2 usage error.
 */

const fs = require('fs');
const path = require('path');

function stripQuotes(v) {
  return String(v || '').trim().replace(/^["']|["']$/g, '');
}

/** Find the env file that holds STRIPE_SECRET_KEY, nearest first. */
function findEnvFile(explicit) {
  if (explicit) return explicit;
  const candidates = [
    path.join(__dirname, '..', 'server', '.env'),
    path.join(__dirname, '..', '.env'),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && /^STRIPE_SECRET_KEY=/m.test(fs.readFileSync(file, 'utf8'))) return file;
    } catch { /* keep looking */ }
  }
  return candidates[0];
}

function loadKey(envFile) {
  if (process.env.STRIPE_SECRET_KEY) {
    return { key: process.env.STRIPE_SECRET_KEY, source: 'environment' };
  }
  if (process.env.STRIPE_API_KEY) {
    return { key: process.env.STRIPE_API_KEY, source: 'environment' };
  }
  let text = '';
  try { text = fs.readFileSync(envFile, 'utf8'); } catch { return { key: null, source: envFile }; }
  const m = text.match(/^STRIPE_SECRET_KEY=(.*)$/m);
  return { key: m ? stripQuotes(m[1]) : null, source: envFile };
}

function keyMode(key) {
  if (/^(sk|rk)_live/.test(key)) return 'live';
  if (/^(sk|rk)_test/.test(key)) return 'test';
  return 'unknown';
}

function money(amount, currency) {
  const value = Number(amount || 0) / 100;
  const code = String(currency || 'usd').toUpperCase();
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(value);
  } catch {
    return `${value.toFixed(2)} ${code}`;
  }
}

function sources(entry) {
  const st = (entry && entry.source_types) || {};
  const parts = Object.entries(st)
    .filter(([, v]) => Number(v) > 0)
    .map(([k, v]) => `${k} ${money(v, entry.currency)}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

function printText(balance, payouts) {
  console.log(`Stripe balance · ${balance.livemode ? 'live' : 'test'} account`);
  const available = balance.available || [];
  const pending = balance.pending || [];
  if (!available.length && !pending.length) {
    console.log('  (no balance entries)');
  }
  for (const entry of available) {
    console.log(`  available  ${money(entry.amount, entry.currency)}${sources(entry)}`);
  }
  for (const entry of pending) {
    console.log(`  pending    ${money(entry.amount, entry.currency)}${sources(entry)}`);
  }
  if (Array.isArray(payouts)) {
    console.log('  recent payouts:');
    if (!payouts.length) console.log('    (none)');
    for (const p of payouts) {
      const when = p.arrival_date ? new Date(p.arrival_date * 1000).toISOString().slice(0, 10) : '—';
      console.log(`    ${when}  ${money(p.amount, p.currency)}  ${p.status || '—'}  ${p.id || ''}`.trimEnd());
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const opts = { json: false, payouts: false, limit: 5, env: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--payouts') opts.payouts = true;
    else if (a === '--env') opts.env = argv[++i];
    else if (a === '--limit') opts.limit = Math.max(1, Math.min(100, parseInt(argv[++i], 10) || 5));
    else if (a === '-h' || a === '--help') {
      console.log('usage: stripe-balance [--json] [--payouts] [--limit N] [--env PATH]');
      return 0;
    } else {
      console.error(`unknown argument: ${a}`);
      console.error('usage: stripe-balance [--json] [--payouts] [--limit N] [--env PATH]');
      return 2;
    }
  }

  const envFile = findEnvFile(opts.env);
  const { key, source } = loadKey(envFile);
  if (!key) {
    console.error(`No Stripe secret key found (looked in ${source}).`);
    console.error('Expected STRIPE_SECRET_KEY in the project .env (mode 600, entered via /home/ghost/bin/secret-add).');
    return 1;
  }

  let stripe;
  try {
    stripe = require('stripe')(key);
  } catch (err) {
    console.error(`stripe SDK unavailable: ${err.message}`);
    return 1;
  }

  try {
    const balance = await stripe.balance.retrieve();
    let payouts = null;
    if (opts.payouts) {
      const list = await stripe.payouts.list({ limit: opts.limit });
      payouts = (list.data || []).map(p => ({
        id: p.id, amount: p.amount, currency: p.currency, status: p.status,
        arrival_date: p.arrival_date, automatic: p.automatic, method: p.method,
      }));
    }
    if (opts.json) {
      console.log(JSON.stringify({
        mode: keyMode(key),
        livemode: balance.livemode,
        available: balance.available,
        pending: balance.pending,
        ...(payouts ? { payouts } : {}),
      }, null, 2));
    } else {
      printText(balance, payouts);
    }
    return 0;
  } catch (err) {
    console.error(`Stripe API error: ${err.message}`);
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(`stripe-balance: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { findEnvFile, loadKey, keyMode, money };
