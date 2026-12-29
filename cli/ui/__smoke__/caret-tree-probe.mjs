/* Walk the live render tree while a run streams and dump every edit-buffer
 * renderable: where the layout put it, whether it is focused, what it holds.
 *
 * The question this answers: is the caret one row low because the textarea's
 * own screen position is stale, or because there is a second, ghost textarea
 * still holding focus?
 *
 * Usage: bun ui/__smoke__/caret-tree-probe.mjs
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
const WORDS = ('the agent is writing a long answer while the operator keeps typing underneath it ').repeat(6).split(' ');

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
        for (const w of WORDS) { send({ type: 'delta', content: `${w} ` }); await settle(60); }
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

function walk(node, out = [], depth = 0) {
  if (!node || depth > 40) return out;
  out.push({ node, depth });
  let kids = [];
  try { kids = node.getChildren() || []; } catch { kids = []; }
  for (const k of kids) walk(k, out, depth + 1);
  return out;
}

function dump(label) {
  const nodes = walk(setup.renderer.root);
  console.log(`\n== ${label} · ${nodes.length} nodes`);
  for (const { node, depth } of nodes) {
    const name = node.constructor && node.constructor.name;
    if (!/Textarea|EditBuffer|Input/i.test(String(name))) continue;
    let plain = '';
    try { plain = String(node.plainText || '').slice(0, 40); } catch { plain = '<no plainText>'; }
    let cur = null;
    try { cur = node.visualCursor; } catch { cur = null; }
    console.log(`   ${'  '.repeat(depth)}${name} screen=(${node._screenX},${node._screenY}) w=${node.width} h=${node.height} focused=${node.focused} visible=${node.visible} cursorOffset=${(() => { try { return node.cursorOffset; } catch { return '?'; } })()} visualCursor=${JSON.stringify(cur)} text=${JSON.stringify(plain)}`);
  }
  console.log(`   renderer cursor: ${JSON.stringify(setup.renderer.getCursorState())}`);
  const f = setup.captureCharFrame().split('\n');
  const gi = f.findIndex((l) => l.includes('›'));
  console.log(`   '›' drawn on 0-based row ${gi}`);
}

dump('after mount');

setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();
await settle(200);
await setup.flush();
dump('run started');

for (const ch of 'abc') setup.mockInput.pressKeys([ch]);
await setup.flush();
await settle(80);
await setup.flush();
dump('3 chars typed');
process.exit(0);
