#!/usr/bin/env node
/**
 * scout-agent.cjs — our own headless "scout" agent: check email + search/scrape the web, then summarise
 * on our locked relay lane (HAKSTERAI-FLASH).
 *
 * Muse has no source to copy (closed, stripped ELF); this builds the same capability on our own
 * stack, reusing the proven email MCP server and a ScraperAPI + Firecrawl key pool. Read-only by default —
 * it never sends, files, or moves anything.
 *
 * Usage:
 *   node scripts/scout-agent.cjs                       # inbox digest + summary
 *   node scripts/scout-agent.cjs --mail INBOX -n 15    # a folder, more messages
 *   node scripts/scout-agent.cjs --search "invoice"    # full-text over the local store
 *   node scripts/scout-agent.cjs --url https://x.com   # also scrape a page
 *   node scripts/scout-agent.cjs --q "linux 6.12"     # web search (keyless, DDG lite)
 *   node scripts/scout-agent.cjs --url ... --json      # JSON out, no model call
 *
 * Nothing secret is printed: ScraperAPI and Firecrawl keys are read in-process and never logged.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = '/home/ghost/haksterAi';
const EMAIL_SRV = path.join(ROOT, 'server/src/agent/email-mcp-server.cjs');
const KEYS_FILE = path.join(os.homedir(), '.scraperapi_keys');
const FIRECRAWL_FILE = path.join(os.homedir(), '.firecrawl_keys');

/** Firecrawl key pool: ~/.firecrawl_keys (one per line) plus FIRECRAWL_API_KEY* in the project
 *  env files. Values are used in-process only and never printed or logged. */
function firecrawlKeys() {
  const seen = new Set();
  const out = [];
  const add = (v) => { v = String(v || '').trim().replace(/^["']|["']$/g, ''); if (v && !seen.has(v)) { seen.add(v); out.push(v); } };
  try {
    for (const line of fs.readFileSync(FIRECRAWL_FILE, 'utf8').split('\n')) {
      const m = /^\s*(?:[A-Za-z0-9_]+\s*=\s*)?(.+?)\s*$/.exec(line);
      if (m) add(m[1]);
    }
  } catch (_) {}
  for (const f of [path.join(ROOT, 'server/.env'), path.join(ROOT, '.env')]) {
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    for (const line of txt.split('\n')) {
      const m = /^\s*(FIRECRAWL_API_KEY(?:_\d+)?)\s*=\s*(.+)\s*$/.exec(line);
      if (m) add(m[2]);
    }
  }
  return out;
}
const RELAY = process.env.HAKSTER_RELAY || 'http://127.0.0.1:11434/v1';
// Always the locked DeepSeek wire model (§22/§35; owner 2026-12-12 — "use
// deepseek always"). Deliberately NOT read from HAKSTER_MODEL: this box's env
// files export a GLM tag there, which is the drift this literal prevents.
const MODEL = 'deepseek-v4.1-flash:cloud';
const OUT_DIR = path.join(ROOT, 'outputs');

function parseArgs(argv) {
  const a = { mail: null, limit: 10, search: null, q: null, url: null, json: false, out: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--mail') a.mail = argv[++i] || 'INBOX';
    else if (t === '-n' || t === '--limit') a.limit = Math.max(1, Math.min(100, parseInt(argv[++i], 10) || 10));
    else if (t === '--search') a.search = argv[++i] || '';
    else if (t === '--q' || t === '--query') a.q = argv[++i] || '';
    else if (t === '--url') a.url = argv[++i] || '';
    else if (t === '--json') a.json = true;
    else if (t === '--out') a.out = argv[++i];
    else if (t === '--quiet') a.quiet = true;
    else if (t === '-h' || t === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
  }
  return a;
}

/** Minimal MCP stdio client for the email server (line-delimited JSON-RPC). */
class McpClient {
  constructor(script) {
    this.child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.err = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => { this.err += d; });
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (_) { continue; }
        if (msg && msg.id != null && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id);
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'MCP error'));
          else resolve(msg.result);
        }
      }
    });
    this.child.on('exit', (code) => {
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('email server exited ' + (code != null ? code : '') + (this.err ? ': ' + this.err.slice(0, 200) : ''))); }
      this.pending.clear();
    });
  }
  send(obj) { try { this.child.stdin.write(JSON.stringify(obj) + '\n'); } catch (_) {} }
  request(method, params, timeoutMs = 30000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out after ${timeoutMs}ms`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  async init() {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'scout-agent', version: '1.0.0' },
    }, 20000);
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  async tool(name, args, timeoutMs = 60000) {
    const r = await this.request('tools/call', { name, arguments: args || {} }, timeoutMs);
    const text = (r && Array.isArray(r.content) ? r.content : []).filter((c) => c && c.type === 'text').map((c) => c.text).join('\n');
    if (r && r.isError) throw new Error(text || `${name} failed`);
    return text;
  }
  close() { try { this.child.stdin.end(); } catch (_) {} try { this.child.kill(); } catch (_) {} }
}

/** Scrape one URL: ScraperAPI pool first, then a keyless direct fetch. Key never printed.
 *  Returns { text, via }. ScraperAPI renders JS; the direct path is a labelled fallback for
 *  plainly-fetchable pages, so a dead key account never leaves the scrape half unusable. */
async function scrape(url) {
  let keys = [];
  try { keys = fs.readFileSync(KEYS_FILE, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean); }
  catch (_) { keys = []; }
  let lastErr;
  for (const key of keys) {
    try {
      const u = 'https://api.scraperapi.com?api_key=' + encodeURIComponent(key) +
        '&render=true&url=' + encodeURIComponent(url);
      const res = await fetch(u, { headers: { 'User-Agent': 'HaksterAI-Scout/1.0' }, signal: AbortSignal.timeout(70000) });
      if (res.status === 401 || res.status === 403 || res.status === 402) { lastErr = new Error('scraperapi ' + res.status + ' (key rejected/exhausted)'); continue; }
      if (!res.ok) { lastErr = new Error('scraperapi HTTP ' + res.status); continue; }
      let text = await res.text();
      if (text.length > 60000) text = text.slice(0, 60000) + `\n... (truncated, ${text.length} chars)`;
      return { text, via: 'scraperapi (rendered)' };
    } catch (e) { lastErr = e; }
  }
  // Firecrawl pool next (v2 API, key rotation). Any key with credit renders JS.
  let fcErr;
  for (const key of firecrawlKeys()) {
    try {
      const res = await fetch('https://api.firecrawl.dev/v2/scrape', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, formats: ['markdown'], onlyMainContent: true }),
        signal: AbortSignal.timeout(70000),
      });
      if (res.status === 401 || res.status === 402 || res.status === 403) { fcErr = new Error('firecrawl ' + res.status + ' (key rejected/exhausted)'); continue; }
      if (!res.ok) { fcErr = new Error('firecrawl HTTP ' + res.status); continue; }
      const j = await res.json();
      let text = (j && j.data && (j.data.markdown || j.data.content)) || '';
      if (!text) { fcErr = new Error('firecrawl returned no text'); continue; }
      if (text.length > 60000) text = text.slice(0, 60000) + `\n... (truncated, ${text.length} chars)`;
      return { text, via: 'firecrawl (rendered)' };
    } catch (e) { fcErr = e; }
  }
  // No working paid key — fall back to a direct fetch. Honest label, no invented capability.
  try {
    const text = await directFetch(url);
    return { text, via: 'direct-fetch (no JS rendering)' };
  } catch (e) {
    throw new Error('scrape failed — scraperapi: ' + (lastErr ? lastErr.message : 'no keys')
      + '; firecrawl: ' + (fcErr ? fcErr.message : 'no keys') + '; direct: ' + e.message);
  }
}

/** Keyless GET with a browser-ish UA. Follows redirects; bounded; no credentials. */
async function directFetch(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  let text = await res.text();
  if (text.length > 60000) text = text.slice(0, 60000) + `\n... (truncated, ${text.length} chars)`;
  return text;
}

/** Web search via DuckDuckGo lite — keyless, no rendering. Returns [{title,url,snippet}].
 *  Lite markup puts href BEFORE class and wraps links in a //duckduckgo.com/l/?uddg= redirect,
 *  so each anchor is parsed whole and the real target decoded out of uddg. */
async function searchWeb(query, limit = 8) {
  const html = await directFetch('https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(query));
  const strip = (t) => String(t).replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/[ \t]+/g, ' ').trim();
  const realUrl = (raw) => {
    let u = String(raw).replace(/&amp;/g, '&');
    if (u.startsWith('//')) u = 'https:' + u;
    const m = u.match(/[?&]uddg=([^&]+)/);
    if (m) { try { return decodeURIComponent(m[1]); } catch (_) { /* keep u */ } }
    return u;
  };
  const snips = [];
  const sre = /<td\b[^>]*class=(?:"|')result-snippet(?:"|')[^>]*>([\s\S]*?)<\/td>/gi;
  let m;
  while ((m = sre.exec(html)) && snips.length < limit * 2) snips.push(strip(m[1]));
  const out = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let i = 0;
  while ((m = re.exec(html)) && out.length < limit) {
    const attrs = m[1];
    if (!/class=(?:"|')result-link(?:"|'|\s)/.test(attrs)) continue;
    const hm = attrs.match(/href=(?:"|')([^"']+)(?:"|')/);
    if (!hm) continue;
    const url = realUrl(hm[1]);
    if (!/^https?:\/\//i.test(url) || /duckduckgo\.com/i.test(url)) continue;
    out.push({ title: strip(m[2]) || url, url, snippet: snips[i] || '' });
    i++;
  }
  return out;
}

/** Rough HTML → text, so the model gets prose instead of markup. */
function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function summarise(digest) {
  const sys = [
    'You are SCOUT, HaksterAI\'s mail-and-web agent running on HAKSTERAI-FLASH.',
    'You are given raw digests: recent email headers/snippets and optional scraped page text.',
    'Produce a tight brief: (1) mail worth acting on, each with folder and ref; (2) anything urgent;',
    '(3) web findings if a page was scraped; (4) one-line next action. Do not invent details,',
    'do not claim you sent or filed anything, and quote refs exactly as given.',
    'Output only the brief itself — never your reasoning or self-commentary.',
  ].join(' ');

  async function attempt(messages, maxTokens) {
    const res = await fetch(RELAY + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, temperature: 0.2, max_tokens: maxTokens, stream: false }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error('relay HTTP ' + res.status + ': ' + (await res.text()).slice(0, 200));
    const j = await res.json();
    const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
    const fin = (j.choices && j.choices[0] && j.choices[0].finish_reason) || '?';
    return { content: String(msg.content || '').trim(), fin };
  }

  // DeepSeek-Flash reasons first, so give it room and retry once if the budget was spent on
  // reasoning before any content was emitted.
  const messages = [{ role: 'system', content: sys }, { role: 'user', content: digest }];
  let r = await attempt(messages, 2400);
  if (!r.content) {
    r = await attempt([
      { role: 'system', content: sys + ' Be brief; answer immediately with no deliberation.' },
      { role: 'user', content: digest },
    ], 3000);
  }
  if (!r.content) throw new Error('relay returned empty content (finish_reason=' + r.fin + ')');
  return r.content;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const started = Date.now();
  const digest = [];
  const result = { mail: null, search: null, webSearch: null, scrape: null };

  const mcp = new McpClient(EMAIL_SRV);
  try {
    await mcp.init();
    const status = await mcp.tool('email_status', {});
    result.mail = { status };
    digest.push('# EMAIL STATUS\n' + status);

    const folder = args.mail || 'INBOX';
    const recent = await mcp.tool('email_recent', { folder, limit: args.limit }, 90000);
    result.mail.recent = recent;
    digest.push(`\n# RECENT MAIL (${folder}, ${args.limit})\n` + recent);

    if (args.search) {
      const found = await mcp.tool('email_search', { query: args.search, limit: 15 }, 120000);
      result.search = found;
      digest.push(`\n# SEARCH "${args.search}"\n` + found);
    }
  } finally {
    mcp.close();
  }

  if (args.q) {
    const hits = await searchWeb(args.q, 8);
    result.webSearch = { q: args.q, hits };
    digest.push(`\n# WEB SEARCH "${args.q}" (${hits.length} results, duckduckgo lite)\n` +
      (hits.length ? hits.map((h, n) => `${n + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`).join('\n') : '(no results)'));
  }

  if (args.url) {
    const raw = await scrape(args.url);
    const text = htmlToText(raw.text);
    result.scrape = { url: args.url, via: raw.via, chars: text.length, text: text.slice(0, 30000) };
    digest.push(`\n# SCRAPED ${args.url} via ${raw.via} (${text.length} chars)\n` + text.slice(0, 30000));
  }

  const body = digest.join('\n');
  let summary = null;
  if (!args.json) {
    try { summary = await summarise(body); }
    catch (e) { summary = null; result.summaryError = e.message; }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19) + 'Z';
  const outFile = args.out || path.join(OUT_DIR, `scout-${stamp}.md`);
  const md = [
    `# Scout run — ${new Date().toISOString()}`,
    `model: ${MODEL}  ·  lane: ${RELAY}  ·  ${((Date.now() - started) / 1000).toFixed(1)}s`,
    '',
    '## Brief',
    summary || (args.json ? '_(json mode — no model call)_' : `_(model call failed: ${result.summaryError || 'unknown'})_`),
    '',
    '## Digest',
    body,
  ].join('\n');
  try { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, md); } catch (_) {}

  if (args.json) {
    console.log(JSON.stringify({ ...result, summary, outFile, model: MODEL, ms: Date.now() - started }, null, 2));
  } else {
    console.log('');
    console.log(summary || '(no summary — ' + (result.summaryError || 'model call skipped') + ')');
    console.log('');
    console.log(`— saved ${outFile}`);
  }
})().catch((e) => {
  console.error('scout-agent: ' + e.message);
  process.exit(1);
});
