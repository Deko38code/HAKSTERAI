#!/usr/bin/env node
// tool-speed-probe — pins the 2026-12-16 CLI tool audit (owner: "go threw all our
// cli bash curl tools audit all for faster haksterai agent dont break only
// improve always").
//
// Three measured fixes are pinned here:
//   1. fetch_url reads with a byte cap and STOPS at the cap. It used to pull the
//      whole body and slice afterwards, so a big page cost the whole page.
//   2. search_web races the two DuckDuckGo endpoints instead of waiting for the
//      first one to fail before trying the second.
//   3. claude-cli's turn backstop sits ABOVE the lane's own bash ceiling, so a
//      command that legitimately runs minutes is not killed mid-answer.
//
// The rg-vs-grep idea was measured and REJECTED (46 ms grep vs 39-45 ms ripgrep
// on this tree) — there is no check for it because there is no change.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const TOOLS = fs.readFileSync(path.join(root, 'cli', 'tools.js'), 'utf8');
const PROV = fs.readFileSync(path.join(root, 'server', 'src', 'providers.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok  ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail++; console.log(`  ✗   ${name}${detail ? ` — ${detail}` : ''}`); }
};

// ── 1. the capped reader exists, and fetch_url uses it ───────────────────
console.log('\nfetch_url — the body stops at the cap\n');
ok('readCappedBody is defined', /async function readCappedBody\(res, capBytes\) \{/.test(TOOLS));
ok('fetch_url calls it with the requested cap', /const bodyInfo = await readCappedBody\(res, maxBytes\);/.test(TOOLS));
ok('fetch_url no longer downloads the whole body first', !/const body = await res\.text\(\);/.test(TOOLS));
ok('the truncation note reports the real total', /\[\.\.\. truncated at \$\{maxBytes\} bytes of \$\{sizeLabel\}/.test(TOOLS));

// Extract the real function and exercise it against a local streaming server.
const startAt = TOOLS.indexOf('async function readCappedBody(res, capBytes) {');
const endAt = TOOLS.indexOf('function resolveTaskPath(inputPath) {');
const src = TOOLS.slice(startAt, endAt).trim();
ok('the reader can be sliced out for a real test', startAt !== -1 && endAt > startAt, `${src.length} chars`);
const readCappedBody = new Function(`${src}; return readCappedBody;`)();

const TOTAL = 8 * 1024 * 1024;          // 8 MB served
const CAP = 60 * 1024;                  // the tool's default cap
const chunk = Buffer.alloc(64 * 1024, 0x61);

async function serve({ declareLength }) {
  const seen = { enqueued: 0 };
  const server = http.createServer((req, res) => {
    const headers = { 'content-type': 'text/html' };
    if (declareLength) headers['content-length'] = String(TOTAL);
    res.writeHead(200, headers);
    let sent = 0;
    const pump = () => {
      while (sent < TOTAL) {
        const okWrite = res.write(chunk);
        sent += chunk.length;
        seen.enqueued = sent;
        if (!okWrite) { res.once('drain', pump); return; }
      }
      res.end();
    };
    pump();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, port: server.address().port };
}

{
  const { server, seen, port } = await serve({ declareLength: true });
  const res = await fetch(`http://127.0.0.1:${port}/big`);
  const info = await readCappedBody(res, CAP);
  await new Promise((r) => server.close(r));
  ok('the returned text is capped', info.text.length <= CAP, `${info.text.length} chars (cap ${CAP})`);
  ok('it is marked truncated', info.truncated === true);
  ok('the real total is read from content-length', info.total === TOTAL, `${info.total} bytes`);
  ok('the server stopped early instead of sending all 8 MB', seen.enqueued < TOTAL,
    `${(seen.enqueued / 1048576).toFixed(2)} MB enqueued of 8.00 MB`);
}

{
  const { server, seen, port } = await serve({ declareLength: false });
  const res = await fetch(`http://127.0.0.1:${port}/big`);
  const info = await readCappedBody(res, CAP);
  await new Promise((r) => server.close(r));
  ok('with no content-length the total is what was actually read', info.total >= CAP && info.total <= TOTAL, `${info.total} bytes`);
  ok('still stopped early', seen.enqueued < TOTAL, `${(seen.enqueued / 1048576).toFixed(2)} MB enqueued`);
  ok('still capped and marked truncated', info.text.length <= CAP && info.truncated === true);
}

// ── 2. search_web races the two endpoints ────────────────────────────────
console.log('\nsearch_web — both endpoints at once\n');
ok('the two endpoints are fetched concurrently', /Promise\.allSettled\(attempts\.map\(async \(url\) =>/.test(TOOLS));
ok('the sequential for-loop over the endpoints is gone', !/for \(const url of attempts\) \{/.test(TOOLS));
ok('html results are still preferred over lite', /for \(const r of settled\)[\s\S]{0,120}results = parseDdg\(r\.value\);/.test(TOOLS));
ok('one parser handles both result shapes', /const parseDdg = \(html\) =>/.test(TOOLS) && /result__a/.test(TOOLS) && /result-link/.test(TOOLS));
ok('the instant-answer fallback is untouched', /api\.duckduckgo\.com\/\?q=/.test(TOOLS));

// ── 3. the claude-cli turn backstop ──────────────────────────────────────
console.log('\nclaude-cli — the turn backstop sits above the bash budget\n');
const turnMatch = PROV.match(/const CLI_TURN_TIMEOUT_MS = Math\.max\(Number\(process\.env\.HAKSTER_CLI_TURN_TIMEOUT_MS\) \|\| 0, (\d+)\)/);
const bashMaxMatch = PROV.match(/BASH_MAX_TIMEOUT_MS: '(\d+)'/);
ok('the backstop is a named bound', Boolean(turnMatch), turnMatch && `${turnMatch[1]} ms`);
ok('the lane still declares its own 600 s bash max', Boolean(bashMaxMatch), bashMaxMatch && `${bashMaxMatch[1]} ms`);
ok('the backstop is ABOVE the lane bash max', Number(turnMatch?.[1]) > Number(bashMaxMatch?.[1]),
  `${turnMatch?.[1]} > ${bashMaxMatch?.[1]}`);
ok('both lanes use it', (PROV.match(/\}, CLI_TURN_TIMEOUT_MS\);/g) || []).length === 2);
ok('no flat 120 s turn kill is left', !/\}, 120000\);/.test(PROV));
ok('a timeout is reported as a timeout on both lanes',
  (PROV.match(/claude CLI turn timed out after/g) || []).length === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
