// botfather-ad probe — the fleet BotFather's ad commands, exercised through the
// real handler with a fake bot transport. The last check is a real Telegram call
// to a channel that does not exist: it proves the admin check refuses and saves
// nothing (§10, §13 — no unmeasured "saved" claim).
//
// Owner chat comes from server/.env; no token is ever printed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('dotenv').config({ path: new URL('../.env', import.meta.url).pathname, quiet: true });

const factory = require('../src/telegramBotFather.js');
const fs = require('node:fs');
const statePath = new URL('../data/ad-bots.json', import.meta.url);

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
};

const ownerChat = String(process.env.TELEGRAM_OWNER_CHAT || '').trim();
ok('TELEGRAM_OWNER_CHAT is configured', Boolean(ownerChat));

function capture() {
  const sent = [];
  return {
    bot: { sendMessage: async (_c, m) => { sent.push(String(m)); }, deleteMessage: async () => {} },
    sent,
    text: () => sent.join('\n'),
  };
}

async function run(text, chatId = ownerChat) {
  const c = capture();
  const handled = await factory.handleBotFactoryCommand({ text, chatId, bot: c.bot, msg: null });
  return { handled, ...c };
}

const before = (() => { try { return fs.readFileSync(statePath, 'utf8'); } catch (_) { return null; } })();

// 1. /adbot for an unregistered slug explains the create path.
const a1 = await run('/adbot shop');
ok('/adbot handled', a1.handled === true);
ok('/adbot names the create steps', /No bot "shop" registered/i.test(a1.text()) && /\/addbot/.test(a1.text()));

// 2. /adbot for a registered fleet role shows slot + configured state.
const a2 = await run('/adbot uptime');
ok('/adbot uptime shows slot 5', /TELEGRAM_BOT_TOKEN_5/.test(a2.text()), a2.text().slice(0, 200));
ok('/adbot says whether that slot is configured', /\(configured\)|NOT configured/.test(a2.text()));

// 3. /adbot never echoes a token.
ok('/adbot output carries no token', !/\d{6,}:[A-Za-z0-9_-]{20,}/.test(a1.text() + a2.text()));

// 4. /adchannel refuses an unregistered slug without touching settings.
const a3 = await run('/adchannel no_such_bot @nope');
ok('/adchannel refuses an unknown bot', /No bot "no_such_bot"/i.test(a3.text()));

// 5. /adchannel usage line when args are missing.
const a4 = await run('/adchannel uptime');
ok('/adchannel prints usage without a channel', /Usage: \/adchannel/i.test(a4.text()));

// 6. Real Telegram call: a channel that does not exist must be refused, nothing saved.
const a5 = await run('/adchannel uptime @haksterai_probe_channel_does_not_exist');
ok('/adchannel ran the real admin check', a5.handled === true);
ok('/adchannel refused an unreachable channel', /refused the check|not an admin/i.test(a5.text()),
  a5.text().slice(0, 220));
ok('/adchannel did not claim it saved', !/✅/.test(a5.text()));

const afterState = (() => { try { return fs.readFileSync(statePath, 'utf8'); } catch (_) { return null; } })();
ok('ad-bots settings unchanged by the refusals', before === afterState);

// 7. A non-owner chat gets nothing.
const a6 = await run('/adbot uptime', '999000111');
ok('non-owner chat is refused', /owner-only/i.test(a6.text()) && !/TELEGRAM_BOT_TOKEN_5/.test(a6.text()));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
