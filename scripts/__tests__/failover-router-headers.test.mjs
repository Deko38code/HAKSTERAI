import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Pins the double-write guard on the router's response path.
 *
 * 2026-11-30: the router crashed with ERR_HTTP_HEADERS_SENT (six times in the
 * log, four PM2 restarts). A request that failed on the primary was retried on
 * the peer reusing the SAME `res`; the abandoned first attempt's late response
 * then called res.writeHead a second time. The exception was uncaught, the
 * router process died, and haksterai.com (tunnel -> 127.0.0.1:3579 -> router)
 * dropped with it.
 *
 * The functional suites (failover-router, -bind, bluegreen) prove routing still
 * works; this probe proves the crash path is closed and stays closed.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'failover-router.cjs');
const src = fs.readFileSync(SRC, 'utf8');

test('the upstream response callback refuses to write headers twice', () => {
  // The guard must appear in the (ur) => { ... } response callback, before writeHead.
  const cb = src.indexOf('}, (ur) => {');
  assert.ok(cb > -1, 'the upstream response callback is present');
  const head = src.indexOf('res.writeHead(ur.statusCode', cb);
  assert.ok(head > cb, 'the response callback still writes the upstream status');
  const guard = src.slice(cb, head);
  assert.match(guard, /if\s*\(\s*res\.headersSent\s*\|\|\s*res\.writableEnded\s*\)/,
    'the response callback bails out when a response already went out');
  assert.match(guard, /ur\.destroy\(\)/, 'the late upstream is destroyed instead of written');
});

test('a failed attempt only retries on the other side before any response is sent', () => {
  const errBlockStart = src.indexOf("up.on('error'");
  assert.ok(errBlockStart > -1, 'the upstream error handler is present');
  const errBlock = src.slice(errBlockStart, errBlockStart + 1600);
  assert.match(errBlock, /if\s*\(\s*!res\.headersSent\s*&&\s*!res\.writableEnded\s*&&\s*\(\s*req\.method/,
    'the retry is gated on a response not having been sent');
});

test('the 502 fallback never writes over an in-flight response', () => {
  assert.match(src, /if\s*\(\s*!res\.headersSent\s*&&\s*!res\.writableEnded\s*\)\s*\{\s*\n\s*res\.writeHead\(502/,
    'the upstream-unavailable fallback checks both headersSent and writableEnded');
});

test('a stray proxy error can never take the door down', () => {
  assert.match(src, /process\.on\('uncaughtException'/, 'uncaught exceptions are caught and logged');
  assert.match(src, /process\.on\('unhandledRejection'/, 'unhandled rejections are caught and logged');
  // It must log and keep serving — never exit from these handlers.
  const uncaught = src.slice(src.indexOf("process.on('uncaughtException'"));
  const handler = uncaught.slice(0, 400);
  assert.doesNotMatch(handler, /process\.exit/, 'the uncaught handler keeps the process alive');
});
