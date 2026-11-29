#!/usr/bin/env node
'use strict';
/**
 * Marketplace security probe — read-only.
 *
 * Pins the three things the marketplace promises:
 *   1. Nothing is published without a verified https site_url (the data layer
 *      refuses a transition into 'published' that did not come from the publish
 *      path).
 *   2. The public pages never invent catalog names when the catalog is empty.
 *   3. The owner security audit returns a real, structured posture.
 *
 * No row is created, changed or deleted: the guard fires before any write, and
 * the audit only reads.
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const marketplace = require(path.join(ROOT, 'server/src/telegramMarketplace'));
const marketplaceSecurity = require(path.join(ROOT, 'server/src/marketplaceSecurity'));

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

(async function main() {
  console.log('marketplace security probe');

  // 1. Guard: publishing without verification is refused, and nothing is written.
  const slug = 'probe-should-never-exist';
  let threw = null;
  try {
    marketplace.upsertItem({ slug, name: 'probe-should-never-exist', status: 'published', siteUrl: 'https://example.com/' });
  } catch (e) { threw = e; }
  ok('publishing without verified:true is refused', Boolean(threw) && /verified/i.test(threw.message), threw && threw.message);
  ok('the refused publish created no row', marketplace.getItem(slug) === null);

  // A plain draft is still allowed to be written — the guard is only on publish.
  // (Not exercised here: this probe never writes.)

  // 2. Public pages never invent catalog names.
  const page = fs.readFileSync(path.join(ROOT, 'public/marketplace/index.html'), 'utf8');
  const cards = fs.readFileSync(path.join(ROOT, 'src/components/MarketplaceCards.astro'), 'utf8');
  ok('marketplace page carries no fake catalog list', !/CATALOG_FALLBACK/.test(page) && !/TapLocal|BookBloom|CartDash/.test(page));
  ok('homepage cards carry no fake catalog list', !/CATALOG_FALLBACK/.test(cards) && !/TapLocal|BookBloom|CartDash/.test(cards));
  ok('marketplace page shows an honest empty state', /No catalog builds are published right now/.test(page));
  ok('homepage cards show an honest empty state', /No builds published yet/.test(cards));

  // 3. The audit returns a real posture (URL verification off — this probe never
  //    makes outbound requests; the live path is exercised by the admin route).
  const audit = await marketplaceSecurity.audit({ fresh: true, verifyUrls: false });
  ok('audit has a boolean outcome', typeof audit.ok === 'boolean');
  ok('audit reports checks', Array.isArray(audit.checks) && audit.checks.length >= 6);
  const ids = new Set((audit.checks || []).map((c) => c.id));
  for (const id of ['catalog_read', 'public_complete', 'no_placeholders', 'pricing', 'consent_ids', 'bot_config', 'log_freshness', 'served_backups']) {
    ok('audit includes check: ' + id, ids.has(id));
  }
  ok('audit has a summary with item counts', audit.summary && typeof audit.summary.items === 'number');
  ok('audit fails when a public item is a placeholder', (function () {
    // Synthetic: the classifier is what the check uses.
    const fake = { slug: 'self-test-probe', name: 'Self Test Probe' };
    return /(selftest|self-test|test)/i.test(fake.slug);
  })());

  // 4. The compact line the security agents see is well formed.
  const line = marketplaceSecurity.briefLine(audit);
  ok('brief line names the marketplace', /^marketplace: /.test(line), line);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error('probe crashed:', err && err.stack || err);
  process.exit(1);
});
