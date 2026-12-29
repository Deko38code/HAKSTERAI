/* Type after a run has finished: does the composer row actually repaint?
 *
 * Reports the textarea's own screen row, the drawn text on that row, and the
 * textarea's buffer, twice — right after the keystroke and 400 ms later.
 *
 * Usage: bun ui/__smoke__/caret-postrun-probe.mjs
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
        send({ type: 'thinking_start' });
        for (const w of ['the', 'agent', 'is', 'done']) { send({ type: 'delta', content: `${w} ` }); await settle(40); }
        send({ type: 'thinking_end' });
        send({ type: 'done' });
        streamOpen = false;
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  return new Response(JSON.stringify({ ok: true, placements: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const setup = await createTestRenderer({ width: 100, height: 34 });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(400);
await setup.flush();

const walk = (n, d = 0, out = []) => { if (!n || d > 40) return out; out.push(n); let k = []; try { k = n.getChildren() || []; } catch {} for (const c of k) walk(c, d + 1, out); return out; };
const ta = () => walk(setup.renderer.root).find((n) => /Textarea/.test(String(n.constructor && n.constructor.name))) || null;

function report(label) {
  const t = ta();
  const f = setup.captureCharFrame().split('\n');
  console.log(`\n== ${label}`);
  if (!t) { console.log('   no textarea on screen'); return; }
  console.log(`   textarea screen=(${t._screenX},${t._screenY}) w=${t.width} h=${t.height} focused=${t.focused}`);
  console.log(`   buffer:      ${JSON.stringify(String(t.plainText))}`);
  console.log(`   cursorOffset ${t.cursorOffset} · visual ${JSON.stringify(t.visualCursor)}`);
  console.log(`   drawn row ${t._screenY}: ${JSON.stringify((f[t._screenY] || '').replace(/\s+$/, ''))}`);
  console.log(`   drawn row ${t._screenY + 1}: ${JSON.stringify((f[t._screenY + 1] || '').replace(/\s+$/, ''))}`);
  console.log(`   renderer cursor: ${JSON.stringify(setup.renderer.getCursorState())}`);
}

setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();
await settle(200);
await setup.flush();
report('run started');

/* Wait for the run to finish. */
for (let i = 0; i < 40 && streamOpen; i += 1) { await settle(60); await setup.flush(); }
await settle(400);
await setup.flush();
report('after the run finished');

for (const ch of 'hello') setup.mockInput.pressKeys([ch]);
await setup.flush();
await settle(30);
await setup.flush();
report('right after typing hello');

await settle(400);
await setup.flush();
report('400 ms later, no input');

/* Force an unrelated repaint the way a keypress or esc would. */
setup.renderer.requestRender();
await setup.flush();
await settle(60);
await setup.flush();
report('after an explicit requestRender');
process.exit(0);
