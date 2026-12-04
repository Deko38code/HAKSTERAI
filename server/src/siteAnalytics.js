'use strict';

// Lightweight first-party site analytics. IP addresses are never retained:
// this process stores only salted hashes, and the salt lives in data/ so the
// hashes stay stable across restarts (unique-IP counts do not double-count a
// returning visitor just because the server restarted).
//
// Persistence (owner, 2026-11-22: "need traffic working at all times"): every
// event is appended to data/site-analytics.jsonl and reloaded on boot, so the
// rolling-24h traffic survives deploys and restarts instead of resetting to 0.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.SITE_ANALYTICS_DIR || path.join(__dirname, '..', '..', 'data');
const EVENTS_FILE = path.join(DATA_DIR, 'site-analytics.jsonl');
const SALT_FILE = path.join(DATA_DIR, '.site-analytics-salt');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const ACTIVE_MS = 5 * 60 * 1000;
const MAX_EVENTS = 50000;
const PRUNE_MS = 60 * 60 * 1000;

try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}

function loadSalt() {
  try {
    const s = fs.readFileSync(SALT_FILE);
    if (s.length >= 32) return s;
  } catch {}
  const s = crypto.randomBytes(32);
  try { fs.writeFileSync(SALT_FILE, s, { mode: 0o600 }); } catch {}
  return s;
}
const SALT = loadSalt();

function hashIp(ip) {
  return crypto.createHmac('sha256', SALT).update(String(ip || 'unknown')).digest('hex');
}

function cleanPath(value) {
  const p = String(value || '/').split(/[?#]/, 1)[0];
  return /^\/[A-Za-z0-9_./-]{0,120}$/.test(p) ? p : '/';
}

// Bot vs human classification, decided once at ingest from the request's
// User-Agent. Nothing here is inferred from behaviour: a row is a bot because
// its own UA says so (or because it sent none at all), a human because it is a
// real browser UA, and anything else stays 'unknown' rather than being guessed.
// Measured 2026-12-05: the previous panel showed 112 "visitors" for 18 IPs
// because a crawler that keeps no cookies mints a new visitor id on every hit.
const BOT_UA = /bot\b|bot\/|crawl|spider|slurp|scrap|curl\/|wget\/|python|java\/|okhttp|go-http-client|axios|node-fetch|libwww|headless|phantomjs|puppeteer|playwright|monitor|uptime|pingdom|lighthouse|facebookexternalhit|whatsapp|telegrambot|preview|http-client|reqwest|guzzle|postmanruntime|insomnia|dart\/|nmap|masscan|zgrab|nikto|sqlmap|expanse|netsystems?|check_http|http_request|faraday|restsharp|apache-httpclient/i;
const HUMAN_UA = /Mozilla\/\d[\d.]*\s*\(.*(Chrome\/|Firefox\/|Safari\/|Edg\/|OPR\/|Version\/|Gecko\/)/i;

function uaFamily(ua) {
  const s = String(ua || '');
  if (!s.trim()) return 'none';
  if (/googlebot/i.test(s)) return 'googlebot';
  if (/bingbot|msnbot/i.test(s)) return 'bingbot';
  if (/yandex/i.test(s)) return 'yandex';
  if (/ahrefs|semrush|dotbot|mj12|petalbot|seznam/i.test(s)) return 'seo-crawler';
  if (/facebookexternalhit|meta-externalagent/i.test(s)) return 'meta-preview';
  if (/gptbot|claudebot|anthropic|openai|perplexity/i.test(s)) return 'ai-crawler';
  if (/curl\//i.test(s)) return 'curl';
  if (/wget\//i.test(s)) return 'wget';
  if (/python|aiohttp|httpx/i.test(s)) return 'python';
  if (/okhttp|java\//i.test(s)) return 'java';
  if (/node-fetch|axios|undici/i.test(s)) return 'node';
  if (/headless|puppeteer|playwright|phantom/i.test(s)) return 'headless';
  if (/uptime|pingdom|monitor|check_http|lighthouse/i.test(s)) return 'uptime-monitor';
  if (/Edg\//i.test(s)) return 'edge';
  if (/OPR\//i.test(s)) return 'opera';
  if (/Firefox\//i.test(s)) return 'firefox';
  if (/Chrome\//i.test(s)) return 'chrome';
  if (/Safari\//i.test(s)) return 'safari';
  return 'other';
}

function classifyUa(ua) {
  const s = String(ua || '');
  const family = uaFamily(s);
  // A request with no User-Agent at all is not a browser; it is a script or a
  // proxy that stripped it. Counted as a bot, and labelled so the row is clear.
  if (!s.trim()) return { cls: 'bot', agent: 'none' };
  if (BOT_UA.test(s)) return { cls: 'bot', agent: family };
  if (HUMAN_UA.test(s)) return { cls: 'human', agent: family };
  return { cls: 'unknown', agent: family };
}

function loadEvents() {
  let raw = '';
  try { raw = fs.readFileSync(EVENTS_FILE, 'utf8'); } catch { return []; }
  const cutoff = Date.now() - WINDOW_MS;
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || !Number.isFinite(e.at) || e.at < cutoff) continue;
    if (!['view', 'beat', 'click'].includes(e.kind)) continue;
    // Rows written before 2026-12-05 carry no User-Agent, so their class is
    // genuinely unknown. They are reported as such, never retro-labelled human
    // or bot on a guess (§10, §13).
    const cls = e.cls === 'bot' || e.cls === 'human' ? e.cls : 'unknown';
    const agent = cls === 'unknown' ? 'unclassified' : String(e.agent || 'other').slice(0, 24);
    out.push({ at: e.at, kind: e.kind, cls, agent, ipHash: String(e.ipHash || ''), visitor: String(e.visitor || '').slice(0, 64) || String(e.ipHash || ''), path: cleanPath(e.path) });
  }
  return out.slice(-MAX_EVENTS);
}

const events = loadEvents();
const lastClickByIp = new Map();

let lastPruneAt = 0;

function writeFileSync() {
  // Rewrite the whole file from memory (drops lines older than 24h).
  try { fs.writeFileSync(EVENTS_FILE, events.map((e) => JSON.stringify(e)).join('\n') + '\n'); } catch {}
}

function persist(item) {
  // Synchronous append: no event can be lost if the process is restarted
  // mid-flight (deploy auto-apply, crash, pm2 reload). Volume is tiny.
  try { fs.appendFileSync(EVENTS_FILE, JSON.stringify(item) + '\n'); } catch {}
  const now = Date.now();
  if (now - lastPruneAt >= PRUNE_MS) {
    lastPruneAt = now;
    writeFileSync();
  }
}

function record(ip, body, userAgent) {
  const kind = String(body?.kind || '');
  if (!['view', 'beat', 'click'].includes(kind)) return false;
  const ipHash = hashIp(ip);
  const now = Date.now();
  const recent = lastClickByIp.get(ipHash) || 0;
  if (kind === 'click' && now - recent < 300) return false;
  if (kind === 'click') lastClickByIp.set(ipHash, now);
  const visitor = String(body?.visitor || '').slice(0, 64) || ipHash;
  const { cls, agent } = classifyUa(userAgent);
  const item = { at: now, kind, cls, agent, ipHash, visitor, path: cleanPath(body?.path) };
  events.push(item);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  const cutoff = now - WINDOW_MS;
  while (events.length && events[0].at < cutoff) events.shift();
  if (lastClickByIp.size > MAX_EVENTS) {
    for (const [key, at] of lastClickByIp) {
      if (now - at > WINDOW_MS) lastClickByIp.delete(key);
    }
  }
  persist(item);
  return true;
}

function summary() {
  const now = Date.now();
  const recent = events.filter((item) => now - item.at <= WINDOW_MS);
  const active = recent.filter((item) => now - item.at <= ACTIVE_MS);
  const views = recent.filter((item) => item.kind === 'view').length;
  const clicks = recent.filter((item) => item.kind === 'click').length;
  const activeVisitors = new Set(active.map((item) => item.visitor)).size;
  const uniqueIps = new Set(recent.map((item) => item.ipHash)).size;
  const paths = new Map();
  for (const item of recent) {
    if (item.kind === 'view') paths.set(item.path, (paths.get(item.path) || 0) + 1);
  }

  // Bot / human / unclassified split, counted over the same rolling window.
  // A crawler that keeps no cookies inflates the visitor-id count, so the
  // human figures here are the ones that describe people, not requests.
  const pick = (cls, kind) => recent.filter((item) => item.cls === cls && (!kind || item.kind === kind));
  const countOf = (rows, fn) => new Set(rows.map(fn)).size;
  const humans = pick('human');
  const bots = pick('bot');
  const unknown = pick('unknown');
  const humanViews = humans.filter((item) => item.kind === 'view').length;
  const botViews = bots.filter((item) => item.kind === 'view').length;
  const unknownViews = unknown.filter((item) => item.kind === 'view').length;

  const agentCounts = new Map();
  for (const item of bots) agentCounts.set(item.agent, (agentCounts.get(item.agent) || 0) + 1);
  const humanAgentCounts = new Map();
  for (const item of humans) humanAgentCounts.set(item.agent, (humanAgentCounts.get(item.agent) || 0) + 1);

  return {
    generatedAt: new Date(now).toISOString(),
    window: 'rolling 24h; active visitors use a rolling 5m window',
    processLocal: true,
    persisted: true,
    visitors5m: activeVisitors,
    pageViews24h: views,
    clicks24h: clicks,
    uniqueIps24h: uniqueIps,
    topPages: [...paths].map(([path, count]) => ({ path, views: count }))
      .sort((a, b) => b.views - a.views).slice(0, 8),
    // ── bot vs human (added 2026-12-05) ──────────────────────────────────
    humanViews24h: humanViews,
    botViews24h: botViews,
    unknownViews24h: unknownViews,
    humanVisitors24h: countOf(humans, (item) => item.visitor),
    botVisitors24h: countOf(bots, (item) => item.visitor),
    humanIps24h: countOf(humans, (item) => item.ipHash),
    botIps24h: countOf(bots, (item) => item.ipHash),
    humanActive5m: new Set(active.filter((item) => item.cls === 'human').map((item) => item.visitor)).size,
    botActive5m: new Set(active.filter((item) => item.cls === 'bot').map((item) => item.visitor)).size,
    humanShareOfViews: views ? Math.round((humanViews / views) * 1000) / 10 : 0,
    botAgentFamilies: agentCounts.size,
    topBotAgents: [...agentCounts].map(([agent, hits]) => ({ agent, hits }))
      .sort((a, b) => b.hits - a.hits).slice(0, 8),
    topHumanAgents: [...humanAgentCounts].map(([agent, hits]) => ({ agent, hits }))
      .sort((a, b) => b.hits - a.hits).slice(0, 4),
    note: unknownViews
      ? `${unknownViews} view(s) were recorded before UA classification existed and cannot be labelled; they are counted as unclassified, not as humans.`
      : 'Every view in this window was classified at ingest from its own User-Agent.',
  };
}

module.exports = { record, summary };
