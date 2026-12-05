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

function forward(req, res) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
  }
  const chunks = [];
  let sent = false;
  const up = http.request(
    { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path: req.url, headers },
    (upRes) => {
      sent = true;
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  up.on('error', (err) => {
    if (sent) return;
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'upstream_unreachable', detail: String(err.message || err) }));
  });
  req.pipe(up);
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

  // Muse tolerates a missing config document today (no user-visible error), so
  // this route keeps Ollama's own answer rather than inventing flags.
  return forward(req, res);
});

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(`[muse-endpoint-proxy] listening on 0.0.0.0:${LISTEN_PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT} (model ${WIRE_MODEL})`);
});
