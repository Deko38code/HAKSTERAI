/* The full recap is latched off while the composer holds text (so nothing
 * under the input bar can resize the caret). This proves it comes back: run a
 * task, then clear the box, and the recap block must appear and the composer
 * must settle on one row — never oscillating.
 *
 * Usage: bun ui/__smoke__/caret-recap-release-probe.mjs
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

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/api/tui/status')) return new Response(JSON.stringify({ phase: 'idle', connected: true, model: 'p', trust: 3, tokens: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (u.includes('/api/agent/run/status')) return new Response(JSON.stringify({ ok: true, alive: streamOpen }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (u.includes('/api/agent/run')) {
    streamOpen = true;
    const body = new ReadableStream({
      async start(c) {
        const send = (f) => c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
        send({ type: 'thinking_start' });
        send({ type: 'tool_call_start', tool: 'bash', args: { command: 'pm2 status' } });
        await settle(250);
        send({ type: 'tool_call_result', tool: 'bash', ok: true, result: 'online' });
        send({ type: 'delta', content: 'deploycheck is green ' });
        await settle(250);
        send({ type: 'thinking_end' });
        send({ type: 'done' });
        streamOpen = false;
        c.close();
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

const rows = [];
function snap(label) {
  const t = ta();
  const f = setup.captureCharFrame().split('\n');
  const recap = f.findIndex((l) => l.includes('full recap'));
  rows.push({ label, y: t ? t._screenY : -1, recap });
  console.log(`\n== ${label} · composer row ${t ? t._screenY : '?'} · recap row ${recap}`);
  f.slice(-9).forEach((l, i) => console.log(`   ${String(f.length - 9 + i).padStart(2)} ${JSON.stringify(l.replace(/\s+$/, ''))}`));
}

setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();
await settle(300);
await setup.flush();
snap('run started, draft cleared by submit');

/* The owner's case: type a steer while the run is live and let the run end
 * underneath the fingers. The composer row must not move. */
const DRAFT = 'also check the logs';
for (const ch of DRAFT) { setup.mockInput.pressKeys([ch]); await setup.flush(); await settle(25); }
snap('typed a steer mid-run');

for (let i = 0; i < 60 && streamOpen; i += 1) { await settle(50); await setup.flush(); }
await settle(300);
await setup.flush();
snap('run finished under the fingers');

/* Clear whatever the box still holds so the latch is released. */
const t = ta();
const n = t ? String(t.plainText || '').length : 0;
for (let i = 0; i < n + 2; i += 1) setup.mockInput.pressKeys(['\b']);
await setup.flush();
await settle(120);
await setup.flush();
snap('draft cleared');

const caretRows = [...new Set(rows.map((r) => r.y))];
console.log(`\n  composer rows seen: ${caretRows.join(',')}`);
console.log(`  recap visible after clearing the box: ${rows[rows.length - 1].recap >= 0 ? 'yes' : 'NO'}`);
process.exit(0);
