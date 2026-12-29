/* What does a live image do to the renderer while the operator types?
 *
 * LiveImageViewer moves the terminal cursor with a raw escape and, until now,
 * never put it back; it also pauses the renderer on every frame. This probe
 * mounts one over a real PNG, then reports the renderer's control state, how
 * many frames arrive, and where the cursor is left after a frame.
 *
 * Usage: bun ui/__smoke__/image-cursor-probe.mjs
 */
import React from 'react';
process.env.HOME = '/tmp/probe-home';
process.env.HAKSTER_NO_INTRO = '1';
process.env.HAKSTER_GRAPHICS = '1';

/* Capture the raw escape traffic the image path writes straight to stdout. */
const raw = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => { raw.push(String(chunk)); return true; };

const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: LiveImageViewer } = await import('/home/ghost/haksterAi/cli/ui/src/components/LiveImageViewer.jsx');

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = '/home/ghost/haksterAi/miniforge-logo-1440.png';

const setup = await createTestRenderer({ width: 100, height: 30 });
const root = createRoot(setup.renderer);
let frames = 0;
setup.renderer.on('frame', () => { frames += 1; });

flushSync(() =>
  root.render(
    React.createElement(
      'box',
      { style: { width: 100, height: 30, flexDirection: 'column' } },
      React.createElement('text', null, 'some text above the image'),
      React.createElement(LiveImageViewer, {
        width: 60,
        height: 8,
        source: { kind: 'file', ref: PNG, name: 'logo.png' },
        graphics: true,
        label: 'logo.png',
      }),
      React.createElement('text', null, 'typing happens here'),
    ),
  ),
);
await setup.flush();
await settle(300);
await setup.flush();

const r = setup.renderer;
const before = frames;
/* Force a few ordinary renders, the way typing does. */
for (let i = 0; i < 5; i += 1) {
  r.requestRender();
  await setup.flush();
  await settle(30);
}
await setup.flush();

console.log(`  controlState: ${r._controlState}`);
console.log(`  _isRunning:   ${r._isRunning}`);
console.log(`  frames:       ${before} before the typing burst, ${frames} after`);
console.log(`  cursor state: ${JSON.stringify(r.getCursorState())}`);
const joined = raw.join('');
console.log(`  raw writes:   ${raw.length} chunks · ${joined.length} bytes`);
console.log(`  cursor moves: ${(joined.match(/\x1b\[\d+;\d+H/g) || []).length} · save ${(joined.match(/\x1b7/g) || []).length} · restore ${(joined.match(/\x1b8/g) || []).length}`);
console.log(`  placements:   ${(joined.match(/\x1b_Ga=p/g) || []).length}`);
const tail = joined.slice(-120).replace(/\x1b/g, '\\e');
console.log(`  raw tail:     ${JSON.stringify(tail)}`);
process.exit(0);
