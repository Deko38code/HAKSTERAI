/* Types while a turn is streaming — the "sometimes" in the owner's report.
 *
 * Plain typing at rest is already covered by caret-steps-probe. This one keeps
 * an agent run live (deltas arriving every ~60 ms for a few seconds, exactly
 * like a real stream) and types into the composer underneath it, then checks
 * that the caret still sits immediately after the last typed character.
 *
 * A caret that snaps back to the start, parks on the wrong row, or freezes
 * while the stream writes is the glitch. Usage: bun ui/__smoke__/caret-live-probe.mjs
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
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (u.includes('/api/agent/run/status')) {
    return new Response(JSON.stringify({ ok: true, alive: streamOpen }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (u.includes('/api/agent/run')) {
    streamOpen = true;
    const body = new ReadableStream({
      async start(controller) {
        const send = (f) => controller.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
        send({ type: 'thinking_start' });
        for (const w of WORDS) {
          send({ type: 'delta', content: `${w} ` });
          await settle(60);
        }
        send({ type: 'thinking_end' });
        send({ type: 'done' });
        streamOpen = false;
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  return new Response(JSON.stringify({ ok: true, placements: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

const setup = await createTestRenderer({ width: 100, height: 34 });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(400);
await setup.flush();

const caret = () => {
  const c = setup.captureSpans().cursor;
  return [c[0] - 1, c[1] - 1];
};
const composerRow = () => {
  const f = setup.captureCharFrame().split('\n');
  const gi = f.findIndex((l) => l.includes('›'));
  return { gi, row: f[gi] || '' };
};

/* Start the run so the transcript is streaming under us. */
setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();
await settle(150);
await setup.flush();

console.log('run started, typing into the composer while it streams');
const TEXT = 'also check the logs while that runs for me please now';
const anomalies = [];
for (const ch of TEXT) {
  setup.mockInput.pressKeys([ch]);
  await setup.flush();
  await settle(55);
  await setup.flush();
  const [x, y] = caret();
  const { gi, row } = composerRow();
  const right = row.indexOf('│', 2);
  const body = row.slice(5, right < 0 ? undefined : right).replace(/\s+$/, '');
  const expectedCol = 5 + body.length;
  if (y !== gi || x !== expectedCol) {
    anomalies.push(`'${ch}': caret ${x},${y} · expected ${expectedCol},${gi} · row ${JSON.stringify(row.slice(0, 60))}`);
  }
}
console.log(`  anomalies: ${anomalies.length}`);
anomalies.slice(0, 15).forEach((a) => console.log(`   ! ${a}`));
await setup.flush();
const [fx, fy] = caret();
console.log(`  final caret ${fx},${fy}`);
process.exit(0);
