'use strict';
/**
 * hakster farm — per-instance application.
 *
 * One process per instance, exactly as the farm layout specifies:
 *   /opt/hakster/app/app.py  ->  server/src/farm/app.js
 *
 * The original design used FastAPI; this box has no fastapi/uvicorn installed
 * and the rest of the server is Node 24, so the same contract is implemented
 * with the Node core http module: no dependencies, no build step.
 *
 * Contract (fixed — farm.sh depends on it):
 *   INSTANCE_NAME  env  name of this instance (default "default")
 *   PORT           env  port to bind on 127.0.0.1
 *   GET /healthz        -> 200 {"ok":true,"instance","port","pid","uptime_s","ts"}
 *   GET /               -> same payload (instance identity)
 *   SIGTERM / SIGINT    -> graceful shutdown, exit 0
 */

const http = require('node:http');

const INSTANCE = process.env.INSTANCE_NAME || 'default';
const PORT = Number.parseInt(process.env.PORT || '0', 10);
const HOST = process.env.BIND_HOST || '127.0.0.1';
const STARTED_AT = Date.now();

if (!Number.isInteger(PORT) || PORT <= 0) {
  console.error(`[farm:${INSTANCE}] fatal: PORT must be a positive integer, got ${JSON.stringify(process.env.PORT)}`);
  process.exit(2);
}

function payload() {
  return {
    ok: true,
    instance: INSTANCE,
    port: PORT,
    pid: process.pid,
    uptime_s: Math.round((Date.now() - STARTED_AT) / 1000),
    ts: new Date().toISOString(),
  };
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, { ok: false, error: 'method-not-allowed' });
    return;
  }
  if (path === '/healthz' || path === '/readyz' || path === '/') {
    send(res, 200, payload());
    return;
  }
  send(res, 404, { ok: false, error: 'not-found', path });
});

server.on('error', (err) => {
  console.error(`[farm:${INSTANCE}] listen error on ${HOST}:${PORT}: ${err.code || err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[farm:${INSTANCE}] listening on ${HOST}:${PORT} pid=${process.pid}`);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`[farm:${INSTANCE}] ${signal} — shutting down`);
  server.close(() => process.exit(0));
  // Never hang a stop: hard-exit if sockets refuse to drain.
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
