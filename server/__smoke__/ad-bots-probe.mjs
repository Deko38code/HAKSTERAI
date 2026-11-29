// adBots probe — exercises the real module. No mocks, no network fakes.
// Checks that are offline are marked; the Telegram verify is a live getMe.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const adBots = require('../src/adBots.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

console.log('adBots probe');

// 1. Creative is real copy that carries the landing URL.
const c = adBots.creativeFor('haksterai');
ok('creativeFor(haksterai) returns copy', Boolean(c && c.text && c.text.length > 20));
ok('creative carries the real URL', Boolean(c && c.url === 'https://haksterai.com'));

// 2. Rendering includes text + url.
const rendered = adBots.renderAd(c);
ok('renderAd includes text and url', rendered.includes(c.text) && rendered.includes(c.url));

// 3. Unknown product is refused, not guessed.
ok('unknown product returns null', adBots.creativeFor('nope') === null);

// 4. Status shape + telegram configured from a live token.
const st = adBots.status();
ok('status lists products', Array.isArray(st.products) && st.products.includes('phantomide'));
ok('status reports telegram configured', st.platforms.telegram.configured === true,
  JSON.stringify(st.platforms.telegram));
ok('status does not leak a token', !JSON.stringify(st).match(/bot\d{6,}:/));

// 5. Meta/IG unconfigured → refuse with exact env names (no fake post).
const meta = st.platforms['meta-page'];
ok('meta-page reports not configured', meta.configured === false);
ok('meta-page names the env vars it needs',
  meta.needs.includes('META_PAGE_TOKEN') && meta.needs.includes('META_PAGE_ID'), JSON.stringify(meta.needs));

// 6. post() without approval is refused.
const r1 = await adBots.post({ platform: 'telegram', product: 'haksterai' });
ok('post refuses when not approved', r1.ok === false && /approved/i.test(r1.error || ''), JSON.stringify(r1));

// 7. post() on an unconfigured platform refuses with needs, no network write.
const r2 = await adBots.post({ platform: 'meta-page', product: 'haksterai', approved: true });
ok('post on unconfigured meta-page refuses with needs',
  r2.ok === false && Array.isArray(r2.needs) && r2.needs.length > 0, JSON.stringify(r2));

// 8. Live verification reads (real API).
const v = await adBots.verify('telegram', st);
ok('telegram verify is a live API read', v.configured === true && typeof v.ok === 'boolean',
  JSON.stringify({ ok: v.ok, account: v.account, error: v.error }));

const vm = await adBots.verify('meta-page', st);
ok('meta-page verify reports unconfigured without calling out', vm.configured === false && Array.isArray(vm.needs));

// 9. Fleet bots: our own BotFather registers them; the ad poster resolves by slot/name.
const pickDefault = adBots.resolveTelegramBot({});
ok('default ad bot resolves to a token', Boolean(pickDefault.token) && /slot \d+/.test(pickDefault.label || ''),
  JSON.stringify({ label: pickDefault.label }));

const pickSlot = adBots.resolveTelegramBot({ botSlot: 4 });
ok('botSlot picks that exact fleet slot', Boolean(pickSlot.token) && pickSlot.label === 'slot 4',
  JSON.stringify({ label: pickSlot.label }));

const pickMissingSlot = adBots.resolveTelegramBot({ botSlot: 99 });
ok('unknown slot falls back instead of returning nothing', Boolean(pickMissingSlot.token),
  JSON.stringify({ label: pickMissingSlot.label }));

const pickName = adBots.resolveTelegramBot({ botName: 'no-such-bot-in-fleet' });
ok('unregistered name falls back instead of failing', Boolean(pickName.token));
ok('a resolved bot never exposes the token in its label', !/\d{6,}:[A-Za-z0-9_-]{20,}/.test(String(pickName.label)));

ok('loadFleet reads a list (empty when nothing registered)', Array.isArray(adBots.loadFleet()));

// 10. Binding a fleet bot to a channel is a real settings write, restored after.
const fsx = require('node:fs');
const statePath = new URL('../data/ad-bots.json', import.meta.url);
let snapshot = null;
try { snapshot = fsx.readFileSync(statePath, 'utf8'); } catch (_) {}

const bound = adBots.setPlatform('telegram', { botSlot: 4, channel: '@probe_channel' });
const after = adBots.status().platforms.telegram;
ok('setPlatform binds a fleet bot slot', bound.ok === true && after.bot === 'slot 4', JSON.stringify(after));
ok('bound channel becomes the telegram target', after.target === '@probe_channel', JSON.stringify(after.target));
ok('binding marks the telegram target public', after.public === true);
ok('binding never stores or echoes a token', !JSON.stringify(after).match(/bot\\d{6,}:/));

// restore exactly what was on disk before the probe touched settings
try {
  if (snapshot !== null) fsx.writeFileSync(statePath, snapshot);
  else fsx.rmSync(statePath, { force: true });
} catch (_) {}
ok('setPlatform refuses an unknown platform', adBots.setPlatform('myspace', {}).ok === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
