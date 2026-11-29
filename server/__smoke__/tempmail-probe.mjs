#!/usr/bin/env node
'use strict';

/**
 * tempmail-probe — proves server/src/tempMail.js works against the live
 * Guerrilla Mail API: it creates a real inbox, lists it, waits for the delivered
 * welcome message, fetches its body and extracts links/codes.
 *
 * Run: node server/__smoke__/tempmail-probe.mjs
 * Exit 0 = all checks pass; non-zero = a check failed or the API was unreachable.
 */

import assert from 'node:assert';
const tm = (await import('../src/tempMail.js')).default;

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') throw new Error('check must be sync');
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name} — ${e.message}`);
    fail++;
  }
}

(async () => {
  console.log('tempMail live probe');

  // Pure helpers — no network.
  check('slugAlias sanitises to a safe local part', () => {
    assert.equal(tm.slugAlias('  Hakster AI!! '), 'haksterai');
    assert.equal(tm.slugAlias(''), 'haksterai');
  });
  check('extractLinks de-dupes and trims trailing punctuation', () => {
    const links = tm.extractLinks('see https://a.test/x. and https://a.test/x and http://b.test/y');
    assert.deepEqual(links, ['https://a.test/x', 'http://b.test/y']);
  });
  check('firstLink matches a pattern', () => {
    const l = tm.firstLink(['https://x.test/a', 'https://y.test/verify?t=1'], /verify/);
    assert.equal(l, 'https://y.test/verify?t=1');
  });
  check('stripHtml collapses tags and decodes entities', () => {
    const t = tm.stripHtml('<p>Hello&nbsp;<b>World</b></p><script>x()</script>');
    assert.ok(/Hello\s+World/.test(t), t);
    assert.ok(!/x\(\)/.test(t));
  });

  // Live — create an inbox and read a real delivered message.
  let inbox;
  try {
    inbox = await tm.createInbox({ alias: 'haksterai-probe' });
  } catch (e) {
    console.log(`  ! live API unreachable: ${e.message}`);
    console.log(`\nRESULT: ${pass} passed, ${fail} failed, live checks BLOCKED`);
    process.exit(3);
  }
  check('createInbox returned an address with @', () => {
    assert.ok(/@/.test(inbox.address), inbox.address);
  });
  check('createInbox returned a session token', () => {
    assert.ok(inbox.sidToken && inbox.sidToken.length > 8);
  });
  check('alias applied to the address', () => {
    assert.ok(inbox.address.startsWith('haksterai-probe@'), inbox.address);
  });

  const listed = await tm.listMessages(inbox.sidToken);
  check('listMessages returns an array', () => {
    assert.ok(Array.isArray(listed));
  });

  // The welcome mail is delivered almost immediately; wait up to 45 s for it.
  const welcome = await tm.waitForMessage(inbox.sidToken, {
    pattern: /welcome|guerrilla/i,
    timeoutMs: 45000,
    intervalMs: 4000,
  });
  check('waitForMessage found the delivered welcome mail', () => {
    assert.ok(welcome && welcome.subject, 'no welcome mail arrived');
  });
  check('fetched message carries a body and links', () => {
    assert.ok(welcome.text.length > 0, 'empty body');
    assert.ok(welcome.links.length > 0, 'no links extracted');
  });

  // A pattern that cannot match must return null within the timeout, not hang.
  const t0 = Date.now();
  const none = await tm.waitForMessage(inbox.sidToken, {
    pattern: /definitely-not-in-this-inbox-xyzzy/i,
    timeoutMs: 6000,
    intervalMs: 2000,
  });
  check('waitForMessage times out cleanly on a non-match', () => {
    assert.equal(none, null);
    assert.ok(Date.now() - t0 < 12000, 'timed out too slowly');
  });

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('probe crashed:', e && e.message);
  process.exit(1);
});
