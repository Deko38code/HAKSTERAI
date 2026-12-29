/* Does the composer move while a run streams and the operator types?
 *
 * The caret IS the textarea's screen cell. If the row budget re-fits mid-run —
 * a tool result opening the MCP box, a todo list appearing, a notice row
 * coming and going — the composer changes rows and the caret visibly jumps.
 * That reads as a cursor that "bounces back and forth" while typing.
 *
 * This samples the textarea's screen row every 80 ms through a realistic run
 * and prints every row change, so a re-fit is impossible to miss.
 *
 * Usage: bun ui/__smoke__/caret-reflow-probe.mjs
 */
import React from 'react';
process.env.HOME = '/tmp/probe-home';
process.env.HAKSTER_NO_INTRO = '1';
process.env.HAKSTER_NO_HISTORY = '1';

const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: App } = await import('/home/ghost/haksterAi/cli/ui/src/App.jsx');

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();
let streamOpen = false;

const SCRIPT = [
  { type: 'thinking_start' },
  { type: 'phase', phase: 'plan' },
  { type: 'text', content: 'Looking at the service now. ' },
  { type: 'tool_call_start', tool: 'bash', args: { command: 'pm2 status' } },
  { type: 'tool_call_result', tool: 'bash', ok: true, result: 'hakster online\ncinevault online' },
  { type: 'tool_call_start', tool: 'read_file', args: { path: '/home/ghost/cine-vault-live/server.js' } },
  { type: 'tool_call_result', tool: 'read_file', ok: true, result: 'const express = require("express")' },
  { type: 'mcp_result', server: 'filesystem', tool: 'list_directory', ok: true, result: '/tmp' },
  { type: 'text', content: 'The service is up; the buffer is upstream. ' },
  { type: 'delta', content: 'Checking the playlist source next. ' },
  { type: 'delta', content: 'It looks like the upstream is throttling. ' },
  { type: 'thinking_end' },
  { type: 'done' },
];

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/api/tui/status')) {
    return new Response(JSON.stringify({ phase: 'idle', connected: true, model: 'p', trust: 3, tokens: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/api/agent/run/status')) {
    return new Response(JSON.stringify({ ok: true, alive: streamOpen }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/api/agent/run')) {
    streamOpen = true;
    const body = new ReadableStream({
      async start(controller) {
        const send = (f) => controller.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
        for (const f of SCRIPT) { send(f); await settle(90); }
        streamOpen = false;
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  return new Response(JSON.stringify({ ok: true, placements: [], todos: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const setup = await createTestRenderer({ width: 100, height: 34 });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(400);
await setup.flush();

const walk = (n, d = 0, out = []) => { if (!n || d > 40) return out; out.push(n); let k = []; try { k = n.getChildren() || []; } catch {} for (const c of k) walk(c, d + 1, out); return out; };
const ta = () => walk(setup.renderer.root).find((n) => /Textarea/.test(String(n.constructor && n.constructor.name))) || null;

setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();

const samples = [];
const TEXT = 'check the logs';
let typedIdx = 0;
for (let i = 0; i < 70; i += 1) {
  if (typedIdx < TEXT.length && i % 3 === 0) { setup.mockInput.pressKeys([TEXT[typedIdx]]); typedIdx += 1; }
  await settle(80);
  await setup.flush();
  const t = ta();
  const frame = setup.captureCharFrame().split('\n');
  samples.push({ i, y: t ? t._screenY : -1, h: t ? t.height : -1, off: t ? t.cursorOffset : -1, frame });
}

let prev = null;
let changes = 0;
for (const s of samples) {
  if (prev && s.y !== prev.y) {
    changes += 1;
    console.log(`  step ${String(s.i).padStart(2)}: textarea row ${prev.y} -> ${s.y} (typed ${s.off} chars)`);
    console.log('   before, rows from 24:');
    prev.frame.slice(24).forEach((l, k) => console.log(`     ${String(24 + k).padStart(2)} ${JSON.stringify(l.replace(/\s+$/, ''))}`));
    console.log('   after:');
    s.frame.slice(24).forEach((l, k) => console.log(`     ${String(24 + k).padStart(2)} ${JSON.stringify(l.replace(/\s+$/, ''))}`));
  }
  prev = s;
}
console.log(`\n  distinct textarea rows seen: ${[...new Set(samples.map((s) => s.y))].join(',')}`);
console.log(`  row changes during the run: ${changes}`);
process.exit(0);
