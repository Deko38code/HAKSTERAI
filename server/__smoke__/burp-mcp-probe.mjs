#!/usr/bin/env node
// Burp MCP probe — drives the real hakster MCP server over JSON-RPC and asserts
// the Burp tools are registered and answer correctly.
//
//   node server/__smoke__/burp-mcp-probe.mjs
//
// Read-only: spawns the MCP server, does the handshake, calls each Burp tool,
// then kills the child. Starts no Burp process and writes no file.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '../src/agent/hakster-unified-mcp.py');

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
};

const child = spawn('python3', [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});
child.stderr.setEncoding('utf8');
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

function rpc(method, params = {}, timeoutMs = 45000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, timeoutMs);
    pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method, params = {}) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}
const textOf = (res) => (res?.result?.content || []).map((c) => c.text || '').join('\n');

try {
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'burp-mcp-probe', version: '1.0.0' },
  });
  ok('initialize answers', !!(init.result && init.result.capabilities), init.result?.serverInfo?.name);
  notify('notifications/initialized');

  const list = await rpc('tools/list', {});
  const names = (list.result?.tools || []).map((t) => t.name);
  for (const t of ['burp_status', 'burp_build_extension', 'burp_build_payloads', 'burp_request_template']) {
    ok(`tool registered: ${t}`, names.includes(t));
  }

  const status = await rpc('tools/call', { name: 'burp_status', arguments: {} });
  let st = null;
  try { st = JSON.parse(textOf(status)); } catch { /* ignore */ }
  ok('burp_status returns JSON', st && typeof st === 'object' && 'targets' in st,
     st ? `${st.any_live ? 'live endpoint found' : 'no endpoint live (honest)'}` : 'unparseable');

  const ext = await rpc('tools/call', {
    name: 'burp_build_extension',
    arguments: { purpose: 'scanner-check', class_name: 'ProbeCheck' },
  });
  const src = textOf(ext);
  ok('extension source emitted', src.includes('implements BurpExtension') && src.includes('class ProbeCheck'));
  ok('extension uses Montoya API', src.includes('burp.api.montoya.MontoyaApi'));
  ok('extension carries build script', src.includes('javac'));

  const bad = await rpc('tools/call', { name: 'burp_build_extension', arguments: { purpose: 'nope' } });
  ok('unknown purpose is refused', /error/i.test(textOf(bad)), textOf(bad).slice(0, 60));

  const pl = await rpc('tools/call', { name: 'burp_build_payloads', arguments: { kind: 'sqli' } });
  let plj = null;
  try { plj = JSON.parse(textOf(pl)); } catch { /* ignore */ }
  ok('sqli payload set returned', plj && plj.count > 5, plj ? `${plj.count} payloads` : 'unparseable');

  const req = await rpc('tools/call', { name: 'burp_request_template', arguments: { kind: 'post-json' } });
  let rj = null;
  try { rj = JSON.parse(textOf(req)); } catch { /* ignore */ }
  ok('request template returned', rj && rj.request.includes('POST /api/v1/thing'));
} catch (e) {
  fail++;
  console.log(`  ✗ probe failed: ${e.message}`);
  if (stderr) console.log('  stderr tail:', stderr.split('\n').slice(-3).join(' | '));
} finally {
  child.kill('SIGTERM');
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail === 0 ? 0 : 1);
