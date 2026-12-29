/* Dump the composer block + caret for every keystroke typed while a run streams.
 *
 * caret-live-probe.mjs reports "anomalies" but not enough context to see which
 * of the two things is wrong: the box height budget, or the textarea's own
 * wrap. This prints both, per keystroke.
 *
 * Usage: bun ui/__smoke__/caret-stream-debug-probe.mjs [width] [height]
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
const WORDS = ('the agent is writing a long answer while the operator keeps typing underneath it and the caret must stay exactly where the fingers left it ').repeat(6).split(' ');

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/api/tui/status')) {
    return new Response(JSON.stringify({ phase: 'idle', connected: true, model: 'p', trust: 3, tokens: 0 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (u.includes('/api/agent/run/status')) {
    return new Response(JSON.stringify({ ok: true, alive: streamOpen }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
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
  return new Response(JSON.stringify({ ok: true, placements: [] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
};

const W = Number(process.argv[2] || 100);
const H = Number(process.argv[3] || 34);
const setup = await createTestRenderer({ width: W, height: H });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(400);
await setup.flush();

const lines = () => setup.captureCharFrame().split('\n');
const caret = () => setup.captureSpans().cursor;

function composerBlock() {
  const f = lines();
  const gi = f.findIndex((l) => l.includes('›'));
  if (gi < 0) return { gi: -1, block: [] };
  let top = gi;
  while (top > 0 && !/^\s*[╭┌]/.test(f[top])) top -= 1;
  let bot = gi;
  while (bot < f.length - 1 && !/^\s*[╰└]/.test(f[bot])) bot += 1;
  return { gi, top, bot, block: f.slice(top, bot + 1).map((l, i) => `${top + i}: ${JSON.stringify(l)}`) };
}

/* Start the run so the transcript streams under us. */
setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();
await settle(150);
await setup.flush();

const TEXT = process.argv[4] || 'also check the logs while that runs for me please now ok';
console.log(`\n${W}x${H} · typing ${TEXT.length} chars while a run streams`);
for (const ch of TEXT) {
  setup.mockInput.pressKeys([ch]);
  await setup.flush();
  await settle(55);
  await setup.flush();
  const c = caret();
  const { gi, top, bot, block } = composerBlock();
  console.log(`\n  after '${ch}' · caret=${c[0]},${c[1]} · ›row=${gi} · box=${top}..${bot} (h=${bot - top + 1})`);
  block.forEach((l) => console.log(`    ${l}`));
}
process.exit(0);
