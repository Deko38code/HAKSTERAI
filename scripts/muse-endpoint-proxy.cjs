#!/usr/bin/env node
'use strict';
/**
 * muse-endpoint-proxy — supplies the two `/muse-code/*` routes Muse Code asks its
 * configured endpoint for, and forwards everything else to Ollama untouched.
 *
 * Why: Muse resolves its model catalog with `GET {base}/muse-code/models` on the
 * SAME base_url it uses for chat. Our relay is Ollama (:11434), which has no such
 * route, so the TUI printed
 *   "Could not refresh the model catalog (provider error (HTTP 404))"
 * on every start. This listener answers that route with a catalog describing the
 * one model the relay serves, so the refresh succeeds and Muse learns the context
 * limit (context_limit_known was false / context_limit_tokens 0).
 *
 * It changes no model, route, provider, rate or plan: `/v1/*` is proxied verbatim
 * to Ollama, and the catalog lists exactly the locked wire model (§22, §35).
 *
 * It also answers `POST {base}/muse-code/search`, which is what Muse's web_search
 * tool calls when the operator runs it with
 *   MUSE_ENABLE_WEB_TOOLS=1 MUSE_WEB_SEARCH_MODE=client
 * Without this route Ollama returns 404 and every search fails. The contract was
 * probed against the real client (2026-12-07): a `results` array of objects with
 * `title`, `url`, `snippet` (strings) and a NUMERIC `page_last_modified` — a null
 * or missing value is rejected with "web_search result has an invalid field".
 * Unknown dates are sent as 0; an empty `results` array is valid.
 *
 * Listen: 127.0.0.1 + LAN (0.0.0.0) :11500   Upstream: 127.0.0.1:11434
 */
const http = require('http');

const LISTEN_PORT = Number(process.env.MUSE_PROXY_PORT || 11500);
const UPSTREAM_HOST = process.env.MUSE_PROXY_UPSTREAM_HOST || '127.0.0.1';
const UPSTREAM_PORT = Number(process.env.MUSE_PROXY_UPSTREAM_PORT || 11434);

// The locked wire model (§22/§35). Nothing else is advertised: an endpoint
// answers only this model.
const WIRE_MODEL = 'deepseek-v4.1-flash:cloud';
const CONTEXT_LIMIT = 1048576; // matches CLAUDE_CODE_MAX_CONTEXT_TOKENS (§39.1)
const OUTPUT_LIMIT = 65536;

// Wire shape, captured verbatim from https://api.meta.ai/muse-code/models:
// the standard OpenAI `/v1/models` list, with a `muse-code` block inside
// each entry's `metadata`. This is what the client actually decodes — the
// MSP `ModelListResult` shape and the local cache document are both rejected.
const VARIANTS = {
  minimal: { reasoningEffort: 'minimal' },
  low: { reasoningEffort: 'low' },
  medium: { reasoningEffort: 'medium' },
  high: { reasoningEffort: 'high' },
  xhigh: { reasoningEffort: 'xhigh' },
  max: { reasoningEffort: 'max' },
};

function modelEntry() {
  return {
    id: WIRE_MODEL,
    object: 'model',
    created: Math.floor(Date.UTC(2025, 10, 1) / 1000),
    owned_by: 'meta',
    metadata: {
      'muse-code': {
        name: WIRE_MODEL,
        family: 'deepseek',
        release_date: '2025-11-01',
        is_hidden: false,
        attachment: true,
        reasoning: true,
        temperature: false,
        tool_call: true,
        modalities: { input: ['text'], output: ['text'] },
        limit: { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT },
        options: {
          reasoningEffort: 'high',
          forceReasoning: true,
          include: ['reasoning.encrypted_content'],
        },
        cost: { currency: 'USD', input: '0', output: '0', cached: '0' },
        variants: VARIANTS,
      },
    },
  };
}

function wireDoc() {
  return { object: 'list', data: [modelEntry()] };
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

// ── /muse-code/search ──────────────────────────────────────────────────────
// Backend: DuckDuckGo's HTML endpoint (the same keyless source the in-house
// agent uses), with the lite endpoint as a fallback. Results are cached briefly
// so a model that retries within one run does not hammer DuckDuckGo.
const SEARCH_TTL_MS = 60 * 1000;
const SEARCH_MAX = 8;
const SEARCH_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const searchCache = new Map(); // query -> { at, results }

function stripTags(s) {
  return String(s)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeDdgHref(href) {
  let h = String(href || '').trim();
  const i = h.indexOf('uddg=');
  if (i !== -1) {
    try {
      return decodeURIComponent(h.slice(i + 5).split('&')[0]);
    } catch {
      /* fall through to the raw href */
    }
  }
  if (h.startsWith('//')) h = 'https:' + h;
  return h;
}

async function fetchText(url, opts, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || 9000);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

async function ddgHtml(q) {
  const html = await fetchText('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': SEARCH_UA,
      accept: 'text/html',
    },
    body: new URLSearchParams({ q }).toString(),
  });
  const titles = [
    ...html.matchAll(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g),
  ];
  const snippets = [
    ...html.matchAll(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g),
  ];
  const out = [];
  titles.forEach((m, i) => {
    const url = decodeDdgHref(m[1]);
    const title = stripTags(m[2]);
    if (!url || !title) return;
    out.push({
      title,
      url,
      snippet: snippets[i] ? stripTags(snippets[i][1]) : '',
      page_last_modified: 0,
    });
  });
  return out;
}

async function ddgLite(q) {
  const html = await fetchText('https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(q), {
    headers: { 'user-agent': SEARCH_UA, accept: 'text/html' },
  });
  const links = [
    ...html.matchAll(/<a[^>]*class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/g),
  ];
  const snippets = [
    ...html.matchAll(/<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g),
  ];
  const out = [];
  links.forEach((m, i) => {
    const url = decodeDdgHref(m[1]);
    const title = stripTags(m[2]);
    if (!url || !title) return;
    out.push({
      title,
      url,
      snippet: snippets[i] ? stripTags(snippets[i][1]) : '',
      page_last_modified: 0,
    });
  });
  return out;
}

async function runSearch(query) {
  const key = query.trim().toLowerCase();
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL_MS) return hit.results;

  let rows = [];
  for (const backend of [ddgHtml, ddgLite]) {
    try {
      rows = await backend(query);
    } catch (err) {
      console.log('[search] backend failed:', backend.name, String(err.message || err));
      rows = [];
    }
    if (rows.length) break;
  }
  const seen = new Set();
  const results = [];
  for (const r of rows) {
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    results.push(r);
    if (results.length >= SEARCH_MAX) break;
  }
  searchCache.set(key, { at: Date.now(), results });
  if (searchCache.size > 200) searchCache.delete(searchCache.keys().next().value);
  return results;
}

function handleSearch(req, res) {
  if (req.method === 'HEAD') return json(res, 200, { results: [] });
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size <= 65536) chunks.push(c);
  });
  req.on('end', async () => {
    let query = '';
    try {
      query = String(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').query || '');
    } catch {
      /* a malformed body is a zero-result search, never a 500 */
    }
    let results = [];
    if (query.trim()) {
      try {
        results = await runSearch(query);
      } catch (err) {
        console.log('[search] failed:', JSON.stringify(query), String(err.message || err));
      }
    }
    console.log('[search]', JSON.stringify(query.slice(0, 120)), '->', results.length, 'result(s)');
    json(res, 200, { results });
  });
}



// ── MCP member-name qualification ──────────────────────────────────────────
// Muse declares MCP servers as `namespace` tools, and the model on our relay
// answers with the BARE member name ("meta_agent_health"). Muse's dispatcher
// resolves its own `muse` namespace bare (bash works) but refuses a bare MCP
// member ("unknown tool 'meta_agent_health'"), so the call never reaches the
// server. We qualify MCP members on the way back: the streamed `name` field of
// a function_call becomes `<namespace>.<member>` (e.g.
// mcp__meta_ads.meta_agent_health). Model, provider, route and the locked wire
// model are untouched — this only repairs the tool-call name we hand back.
// Set MUSE_PROXY_QUALIFY=off to disable, or =dunder for `ns__member`.
const QUALIFY_MODE = String(process.env.MUSE_PROXY_QUALIFY || 'dot').toLowerCase();
const QUALIFY_SEP = QUALIFY_MODE === 'dunder' ? '__' : '.';

function memberMap(buf) {
  const map = new Map();
  if (QUALIFY_MODE === 'off' || !buf || !buf.length) return map;
  try {
    const j = JSON.parse(buf.toString('utf8'));
    for (const t of j.tools || []) {
      if (t.type !== 'namespace' || !t.name || t.name === 'muse') continue;
      for (const m of t.tools || []) {
        const n = m.name || (m.function && m.function.name);
        if (n) map.set(n, t.name + QUALIFY_SEP + n);
      }
    }
  } catch {
    /* unparseable request: forward it unchanged */
  }
  return map;
}

function qualifyLine(line, map) {
  if (!map.size || line.indexOf('"name"') === -1) return line;
  return line.replace(/"name"(\s*):(\s*)"([^"]+)"/g, (m, a, b, n) =>
    map.has(n) ? `"name"${a}:${b}"${map.get(n)}"` : m,
  );
}

// ── debug switch (MUSE_PROXY_DEBUG=1) ──────────────────────────────────────
// Logs the tool names a request declares and the tool calls a response emits.
// Off by default; it changes no behaviour and forwards the same bytes.
const DEBUG = /^(1|true|on|yes)$/i.test(String(process.env.MUSE_PROXY_DEBUG || ''));

function debugRequest(path, buf) {
  if (!DEBUG || !buf || !buf.length) return;
  let names = [];
  try {
    const j = JSON.parse(buf.toString('utf8'));
    names = (j.tools || []).map((t) => (t.name || (t.function && t.function.name) || '?') + ':' + (t.type || 'fn'));
  } catch {
    return;
  }
  console.log('[debug] req', path, 'tools=' + names.length, JSON.stringify(names).slice(0, 1200));
}

function debugResponse(acc) {
  if (!DEBUG || !acc) return;
  const seen = new Set();
  for (const raw of acc.split('\n')) {
    const s = raw.replace(/^data:\s*/, '').trim();
    if (!s || s === '[DONE]') continue;
    let j;
    try {
      j = JSON.parse(s);
    } catch {
      continue;
    }
    const items = [];
    if (j.item) items.push(j.item);
    if (j.response && Array.isArray(j.response.output)) items.push(...j.response.output);
    if (Array.isArray(j.choices)) {
      for (const c of j.choices) {
        if (c.delta && c.delta.tool_calls) items.push(...c.delta.tool_calls);
        if (c.message && c.message.tool_calls) items.push(...c.message.tool_calls);
      }
    }
    for (const it of items) {
      const type = String(it.type || (it.function ? 'function' : ''));
      const name = it.name || (it.function && it.function.name);
      if (!name || !/function_call|tool_call/.test(type)) continue;
      const key = type + '|' + name;
      if (seen.has(key)) continue;
      seen.add(key);
      const args = it.arguments || (it.function && it.function.arguments) || '';
      console.log('[debug] resp tool_call', JSON.stringify(name), 'args=' + String(args).slice(0, 400));
    }
  }
}

/**
 * Pin every model on our relay to the locked wire model (§22/§35).
 *
 * Muse normally sends the id the catalog lists, but a client can name another
 * tag. The owner asked for DeepSeek always (2026-12-12), so a JSON /v1 request
 * naming anything else is served by WIRE_MODEL instead of drifting onto GLM.
 * Non-JSON and bodyless requests pass through untouched; the body is only
 * re-serialised when it actually changed. content-length is already stripped
 * as hop-by-hop, so the corrected length is set by Node on write.
 */
function pinModel(url, method, buf) {
  const path = String(url || '').split('?')[0];
  if (String(method || '').toUpperCase() !== 'POST') return buf;
  if (!/^\/v1\//.test(path) || !buf.length) return buf;
  let body;
  try {
    body = JSON.parse(buf.toString('utf8'));
  } catch {
    return buf;
  }
  if (!body || typeof body !== 'object' || typeof body.model !== 'string') return buf;
  if (body.model === WIRE_MODEL) return buf;
  console.log(`[muse-endpoint-proxy] model ${body.model} -> ${WIRE_MODEL} on ${path}`);
  body.model = WIRE_MODEL;
  return Buffer.from(JSON.stringify(body));
}

function forward(req, res) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
  }
  const chunks = [];
  let sent = false;
  let map = new Map();
  const up = http.request(
    { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path: req.url, headers },
    (upRes) => {
      sent = true;
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      const streaming = String(upRes.headers['content-type'] || '').includes('event-stream');
      if (!DEBUG && !map.size) return upRes.pipe(res);
      let acc = '';
      let pending = '';
      upRes.on('data', (c) => {
        const text = c.toString('utf8');
        if (!map.size) {
          if (DEBUG) acc += text;
          return res.write(c);
        }
        pending += text;
        const parts = pending.split('\n');
        pending = parts.pop();
        let out = '';
        for (const line of parts) {
          const fixed = qualifyLine(line, map) + '\n';
          out += fixed;
          if (DEBUG) acc += fixed;
        }
        // a non-SSE body is one line with no trailing newline
        if (!streaming && pending) {
          const fixed = qualifyLine(pending, map);
          if (DEBUG) acc += fixed;
          out += fixed;
          pending = '';
        }
        if (out) res.write(out);
      });
      upRes.on('end', () => {
        if (pending) res.write(qualifyLine(pending, map));
        res.end();
        try {
          debugResponse(acc);
        } catch {
          /* logging must never break a response */
        }
      });
    },
  );
  up.on('error', (err) => {
    if (sent) return;
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'upstream_unreachable', detail: String(err.message || err) }));
  });
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const buf = pinModel(req.url, req.method, Buffer.concat(chunks));
    map = memberMap(buf);
    try {
      debugRequest(req.url || '', buf);
    } catch {
      /* logging must never break a request */
    }
    up.write(buf);
    up.end();
  });
}

function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  res.end(buf);
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  const path = url.split('?')[0];
  const hdrs = Object.keys(req.headers)
    .filter((k) => k !== 'authorization' && k !== 'cookie')
    .map((k) => `${k}=${req.headers[k]}`)
    .join(' | ');
  console.log(new Date().toISOString(), req.method, url, '::', hdrs);

  if (path === '/muse-code/models' || path === '/muse-code/models/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { error: 'method_not_allowed' });
    }
    return json(res, 200, wireDoc());
  }

  if (path === '/muse-code/search' || path === '/muse-code/search/') {
    return handleSearch(req, res);
  }

  // Muse tolerates a missing config document today (no user-visible error), so
  // this route keeps Ollama's own answer rather than inventing flags.
  return forward(req, res);
});

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(`[muse-endpoint-proxy] listening on 0.0.0.0:${LISTEN_PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT} (model ${WIRE_MODEL})`);
});
