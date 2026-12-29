/* Does the caret move while nothing is typed?
 *
 * "Cursor bounces back and forth when I type" means: a keystroke lands, and then
 * the caret keeps moving (or returns) with no further input. This mounts the real
 * App against a streaming run, types one character, then samples the caret and
 * the drawn frame ten times over half a second WITHOUT pressing anything.
 *
 * A clean run reports zero samples that differ from the first one.
 *
 * Usage: bun ui/__smoke__/caret-drift-probe.mjs [width] [height] [image]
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
const WORDS = ('the agent is writing a long answer while the operator keeps typing underneath it ').repeat(5).split(' ');

const IMAGE = process.argv[4] === 'image';
const PNG = '/home/ghost/haksterAi/miniforge-logo-1440.png';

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
        for (const w of WORDS) { send({ type: 'delta', content: `${w} ` }); await settle(70); }
        if (IMAGE) send({ type: 'tool_result', tool: 'screenshot', content: `saved ${PNG}`, image: PNG });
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

const W = Number(process.argv[2] || 100);
const H = Number(process.argv[3] || 34);
const setup = await createTestRenderer({ width: W, height: H });
const root = createRoot(setup.renderer);
flushSync(() => root.render(React.createElement(App, { version: 'probe' })));
await setup.flush();
await settle(400);
await setup.flush();

const walkTree = (n, d = 0, out = []) => { if (!n || d > 40) return out; out.push({ n, d }); let k = []; try { k = n.getChildren() || []; } catch {} for (const c of k) walkTree(c, d + 1, out); return out; };
const ta = () => walkTree(setup.renderer.root).map(({ n: node }) => node).find((node) => /Textarea/.test(String(node.constructor && node.constructor.name))) || null;

const snap = () => {
  const c = setup.captureSpans().cursor;
  const f = setup.captureCharFrame().split('\n');
  return { x: c[0], y: c[1], frame: f };
};
const rowsDiff = (a, b) => {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) if ((a[i] || '') !== (b[i] || '')) out.push(i);
  return out;
};

setup.mockInput.typeText('explain the deploy');
setup.mockInput.pressEnter();
await setup.flush();
await settle(200);
await setup.flush();

console.log(`\n${W}x${H}${IMAGE ? ' with an image result' : ''} · run streaming, typing one char then watching`);
const TEXT = 'check the logs please';
for (const ch of TEXT) {
  setup.mockInput.pressKeys([ch]);
  await setup.flush();
  await settle(30);

  const samples = [];
  for (let i = 0; i < 10; i += 1) {
    await settle(45);
    await setup.flush();
    samples.push(snap());
  }
  const first = samples[0];
  const moved = samples.filter((s) => s.x !== first.x || s.y !== first.y);
  const changedRows = samples.reduce((acc, s) => { rowsDiff(s.frame, first.frame).forEach((r) => acc.add(r)); return acc; }, new Set());
  if (true) {
    const t = ta();
    let drawn = '?';
    try {
      const rowText = setup.captureCharFrame().split('\n')[t._screenY] || '';
      const tail = String(t.plainText).slice(-6);
      drawn = rowText.includes(tail) ? 'drawn' : `MISSING(${JSON.stringify(tail)} vs ${JSON.stringify(rowText.slice(5, 5 + String(t.plainText).length))})`;
    } catch { drawn = '?'; }
    let extra = ` drawn=${drawn}`;
    try { extra = ` · ta=(${t._screenX},${t._screenY}) off=${t.cursorOffset} vis=${JSON.stringify(t.visualCursor)} text=${JSON.stringify(String(t.plainText).slice(-24))}`; } catch { extra = ' · ta=?'; }
    console.log(`  '${ch}': caret ${first.x},${first.y}${extra} · moved ${moved.length}/10 ${moved.length ? JSON.stringify(moved.map((m) => [m.x, m.y])) : ''} · rows changed: ${[...changedRows].sort((a, b) => a - b).join(',') || 'none'}`);
  }
}
console.log('  done');
/* What does the screen and the focus look like at the end? */
{
  const f = setup.captureCharFrame().split('\n');
  console.log('\n  final frame, bottom 10 rows:');
  f.slice(-10).forEach((l, i) => console.log(`   ${String(f.length - 10 + i).padStart(2)} ${JSON.stringify(l.replace(/\s+$/, ''))}`));
  console.log(`  final caret: ${JSON.stringify(setup.captureSpans().cursor)}`);
  const walk = (n, d = 0, out = []) => { if (!n || d > 40) return out; out.push({ n, d }); let k = []; try { k = n.getChildren() || []; } catch {} for (const c of k) walk(c, d + 1, out); return out; };
  const focused = walk(setup.renderer.root).filter(({ n }) => n.focused);
  focused.forEach(({ n, d }) => console.log(`   focused: ${n.constructor.name} ${'  '.repeat(d)}screen=(${n._screenX},${n._screenY}) w=${n.width} h=${n.height}`));
}
process.exit(0);
