#!/usr/bin/env node
'use strict';

/**
 * trade-desk.cjs — drive the trade-signal desk from the shell.
 *
 *   node scripts/trade-desk.cjs --board          # current calls, no send, no write
 *   node scripts/trade-desk.cjs --send           # one real pass, delivered to Telegram
 *   node scripts/trade-desk.cjs --cron           # scheduled pass: stands down once the server owns it
 *   node scripts/trade-desk.cjs --movers         # top gainers/losers + Vegas #1, measured
 *   node scripts/trade-desk.cjs --status         # scheduler / heartbeat / last signals
 *   node scripts/trade-desk.cjs --last 20        # recent signal rows
 *
 * Why a one-shot sender exists: the live server runs the 5-min pass itself, but
 * a pass only proves delivery if a chat actually received it. This runner builds
 * its OWN bot with polling disabled, so it can send one message without a second
 * poller competing with the live fleet (409 conflicts).
 *
 * Secrets: the bot token is read from server/.env in-process and used only in an
 * Authorization header. It is never printed, logged, or placed in argv (§9, §23,
 * §31), and no chat id is printed either.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENV_FILE = path.join(ROOT, 'server', '.env');
const CHAT_FILE = path.join(ROOT, 'server', 'data', 'telegram_chat_ids.json');

function loadEnv(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] !== undefined) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

loadEnv(ENV_FILE);

const desk = require(path.join(ROOT, 'server', 'src', 'tradeAlerts.js'));

function printBoard(board) {
  const rows = [];
  const st = board.sources.stale || {};
  const staleNote = Object.keys(st).filter((k) => st[k]).join(' + ');
  rows.push(`sources: ${board.sources.majorsCycles} major cycles · ${board.sources.tokenRows} token rows · ${board.sources.winnerMints} memecoin mints · snapshot age ${board.sources.majorsSnapAgeMs === null ? '—' : Math.round(board.sources.majorsSnapAgeMs / 1000) + 's'}${staleNote ? ` · ⚠ STALE: ${staleNote} (no calls from stale data)` : ''}`);
  const fmt = (v) => {
    const px = v.price ?? v.ind?.last ?? null;
    const lv = v.levels ? ` entry ${v.levels.entry} stop ${v.levels.stop} target ${v.levels.target} (R:R ${v.levels.rr})` : '';
    const why = (v.reasons || []).slice(0, 2).join('; ');
    const risk = (v.risks || []).length ? ` ⚠ ${v.risks.join('; ')}` : '';
    return `  ${String(v.symbol).padEnd(12)} ${String(v.action).padEnd(10)} score ${String(v.score).padEnd(6)} ${px === null ? '—' : px}${lv}\n      ${why}${risk}`;
  };
  rows.push('', 'MAJORS');
  for (const m of board.majors.slice(0, 12)) rows.push(fmt(m));
  rows.push('', 'KIMCHI / TOKENS');
  for (const t of board.tokens.slice(0, 10)) rows.push(fmt(t));
  rows.push('', 'MEMECOIN WINNER CANDIDATES');
  for (const w of board.winners.slice(0, 5)) {
    rows.push(`  ${String(w.symbol).padEnd(12)} rank ${String(w.rankScore).padEnd(6)} liq ${w.liq === null ? '—' : Math.round(w.liq)} risk ${w.risk}${w.rankable ? ' · rankable' : ''}`);
  }
  const mv = board.movers || {};
  const ps = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`);
  const mvLine = (arr, key) => (arr && arr.length
    ? arr.map((r) => `${r.symbol} ${ps(r[key] != null ? r[key] : r.pct1h)}`).join(' · ')
    : '—');
  rows.push('', 'TOP MOVERS (measured from our own series)');
  rows.push(`  1h  up    ${mvLine(mv.majors1h && mv.majors1h.up, 'pct1h')}`);
  rows.push(`  1h  down  ${mvLine(mv.majors1h && mv.majors1h.down, 'pct1h')}`);
  rows.push(`  24h up    ${mvLine(mv.majors24h && mv.majors24h.up, 'pct24')}`);
  rows.push(`  24h down  ${mvLine(mv.majors24h && mv.majors24h.down, 'pct24')}`);
  rows.push(`  tok up    ${mvLine(mv.tokens && mv.tokens.up, 'pct1h')}`);
  rows.push(`  tok down  ${mvLine(mv.tokens && mv.tokens.down, 'pct1h')}`);
  const w = mv.winner;
  if (w) rows.push(`  vegas #1  ${w.symbol} rank ${w.rankScore ?? '—'} · 1h ${ps(w.chg1)} · 24h ${ps(w.chg24)}${w.rankable ? ' · rankable' : ''}`);
  return rows.join('\n');
}

async function oneShotDeliver(text) {
  const key = process.env.TELEGRAM_BOT_TOKEN_9 ? 'TELEGRAM_BOT_TOKEN_9'
    : process.env.TELEGRAM_BOT_TOKEN_2 ? 'TELEGRAM_BOT_TOKEN_2'
      : null;
  if (!key) return { ok: false, error: 'no trade/coder bot token configured' };

  let chats = [];
  try {
    const data = JSON.parse(fs.readFileSync(CHAT_FILE, 'utf8'));
    chats = (data[key] || []).filter((x = 0) => Number.isFinite(Number(x)));
  } catch { /* no registrations */ }
  if (!chats.length) return { ok: false, error: `${key} has no registered chat — /start the bot once` };

  // node-telegram-bot-api 1.x exports named classes; 0.6x exported the class itself.
  const mod = require(path.join(ROOT, 'server', 'node_modules', 'node-telegram-bot-api'));
  const TelegramBot = typeof mod === 'function' ? mod : (mod.TelegramBot || mod.default);
  if (typeof TelegramBot !== 'function') return { ok: false, error: 'telegram client unavailable (unexpected module shape)' };
  const bot = new TelegramBot(process.env[key], { polling: false });  // no poller: no 409 with the live fleet
  let delivered = 0;
  for (const chatId of chats) {
    try {
      await bot.sendMessage(String(chatId), String(text).slice(0, 3800), { disable_web_page_preview: true });
      delivered++;
    } catch (e) {
      return { ok: false, via: key, error: e.message };
    }
  }
  return { ok: delivered > 0, via: key, delivered };
}

// A scheduled pass runs from cron only while the live server predates the desk
// scheduler. The moment the server restarts carrying this code it owns the
// 5-minute pass itself, and this guard stands cron down — two speakers never
// overlap. (The in-server pass is silence-gated on PORT 3591/3592 by
// server/src/index.js; this one-shot runner has no PORT, so it checks the
// process start time instead of a port.)
function serverOwnsDesk() {
  const codePath = path.join(ROOT, 'server', 'src', 'tradeAlerts.js');
  let codeMtime = null;
  try { codeMtime = fs.statSync(codePath).mtimeMs; } catch { return { owns: false, why: 'desk code not found' }; }

  let pid = null;
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      let cmd = '';
      try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8'); } catch { continue; }
      if (cmd.includes('server/src/index.js') && cmd.includes('haksterAi')) { pid = d; break; }
    }
  } catch { /* no procfs */ }
  if (!pid) return { owns: false, why: 'app process not found' };

  let startMs = null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parts = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(parts[19]);            // field 22: starttime in clock ticks since boot
    const btime = Number((fs.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m) || [])[1]);
    if (Number.isFinite(ticks) && Number.isFinite(btime)) startMs = (btime + ticks / 100) * 1000;
  } catch { /* unreadable */ }
  if (startMs == null) return { owns: false, why: 'app start time unreadable' };

  if (startMs > codeMtime + 5000) {
    return { owns: true, why: `server pid ${pid} started after the desk code — the server owns the pass` };
  }
  return { owns: false, why: `server pid ${pid} predates the desk code — cron speaks` };
}

(async () => {
  if (has('--status')) {
    console.log(JSON.stringify({ status: desk.status(), health: desk.health(), last: desk.signals(5) }, null, 2));
    return;
  }
  if (has('--last')) {
    const rows = desk.signals(Number(val('--last', '20')) || 20);
    if (!rows.length) { console.log('no signals recorded yet'); return; }
    for (const r of rows) console.log(`${r.at}  ${String(r.action).padEnd(10)} ${String(r.symbol).padEnd(12)} ${r.why || ''} ${r.delivered ? '· delivered via ' + (r.via || '?') : '· NOT delivered (' + (r.error || 'unknown') + ')'}`);
    return;
  }
  if (has('--board')) {
    console.log(printBoard(desk.buildBoard()));
    return;
  }
  if (has('--digest')) {
    // Same message the desk sends when it comes online — useful to prove a real
    // chat received it, and to re-send it after fixing delivery. Touches no state.
    const board = desk.buildBoard();
    const live = [...board.majors, ...board.tokens]
      .filter((v) => v && v.action !== 'unknown' && v.action !== 'HOLD')
      .sort((a, b) => Math.abs(b.score || 0) - Math.abs(a.score || 0));
    const text = [
      '📈 *Trade desk online*',
      `${board.majors.length} majors · ${board.tokens.length} tokens · ${board.winners.length} memecoin candidates measured`,
      '',
      ...live.slice(0, 3).map((v) => desk.fmtSignal(v)),
      '',
      `_${live.length} live calls tracked. You'll hear from me when a call changes, hits its stop or target, or needs re-confirming._`,
      '_signal only — you place the trade. Not financial advice._',
    ].join('\n');
    const res = await oneShotDeliver(text);
    console.log(res.ok ? `digest delivered via ${res.via} to ${res.delivered} chat(s)` : `digest NOT delivered: ${res.error}`);
    return;
  }
  if (has('--movers')) {
    const b = desk.buildBoard();
    console.log(JSON.stringify({ at: b.at, stale: b.sources.stale, movers: b.movers }, null, 2));
    return;
  }
  if (has('--send') || has('--cron')) {
    if (has('--cron')) {
      const owns = serverOwnsDesk();
      if (owns.owns) { console.log(`stand down: ${owns.why}`); return; }
    }
    desk.setDeliver(oneShotDeliver);
    const r = await desk.cycle();
    console.log(`pass ${r.at} — board ${r.board.majors.length} majors / ${r.board.tokens.length} tokens / ${r.board.winners.length} mints`);
    if (r.coldStart) console.log(`cold start: seeded ${r.seeded} live calls, sent ${r.sent.length} digest`);
    for (const s of r.sent) console.log(`  ✓ delivered ${s.action} ${s.symbol} (${s.why}) via ${s.via}`);
    for (const s of r.skipped) console.log(`  · held ${s.symbol || s.key}: ${s.why}${s.error ? ' — ' + s.error : ''}`);
    if (!r.sent.length && !r.skipped.length) console.log('  no change — nothing to send');
    return;
  }
  console.log('usage: --board | --movers | --send | --cron | --digest | --status | --last N');
})().catch((e) => { console.error('trade-desk error:', e.message); process.exit(1); });
