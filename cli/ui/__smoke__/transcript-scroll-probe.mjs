/* Probe: the transcript window can actually be scrolled by the operator.
 *
 * The owner's report was "my cli aint letting me scroll output". Two tail pins
 * were involved: the JS one (a 100 ms interval while `follow && live`) and the
 * renderer's own sticky follow, which re-pins on every content change whether or
 * not the operator asked for it. Both now ride on the same `follow` state, and
 * the wheel has to move that state — it used to move the scrollbox offset only.
 *
 * This drives the REAL Transcript inside OpenTUI's test renderer, with the mock
 * mouse, and reads the scroll geometry off the node the component exports. A
 * frame reading is not enough: the window can look parked in one frame and be
 * dragged back by the next burst.
 *
 * Run: bun cli/ui/__smoke__/transcript-scroll-probe.mjs
 */
import React from 'react';

const { createTestRenderer } = await import('@opentui/core/testing');
const { createRoot, flushSync } = await import('@opentui/react');
const { default: Transcript } = await import('../src/components/Transcript.jsx');

const e = React.createElement;
const WIDTH = 80;
const HEIGHT = 20;

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`  PASS ${label}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

const turn = (i, extra = '') => ({
  id: `m${i}`,
  role: i % 2 === 0 ? 'assistant' : 'user',
  text: `turn ${i}: ${'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(2)}${extra}`,
});

const settle = async (setup, ms = 160) => {
  await setup.flush();
  await new Promise((r) => setTimeout(r, ms));
  await setup.flush();
};

const geometry = (node) => {
  const view = node && node.viewport && node.viewport.height ? node.viewport.height : 0;
  const max = Math.max(0, (node && node.scrollHeight ? node.scrollHeight : 0) - view);
  return { top: node ? node.scrollTop : 0, max, view };
};

const setup = await createTestRenderer({ width: WIDTH, height: HEIGHT });
const root = createRoot(setup.renderer);

let messages = Array.from({ length: 14 }, (_, i) => turn(i));
const scrollRef = { current: null };
let live = true;

const paint = () => {
  flushSync(() => root.render(
    e('box', { style: { width: WIDTH, height: HEIGHT, flexDirection: 'column' } },
      e(Transcript, {
        messages, width: WIDTH, height: HEIGHT, live,
        outputLabel: '▶ Output', scrollRef,
      }),
    ),
  ));
};

paint();
await settle(setup, 260);

const initial = geometry(scrollRef.current);
console.log(`content ${initial.max + initial.view} rows · window ${initial.view} · max start ${initial.max}`);
check('the transcript overflows, so there is something to scroll', initial.max > 5, `max start ${initial.max}`);
check('a live transcript starts on the tail', initial.top >= initial.max - 1, `top ${initial.top} / max ${initial.max}`);

/* 1. The wheel is the operator's input. One notch up must move the window and
 *    must stop the tail pin — before the fix it moved and was dragged back. */
await setup.mockMouse.scroll(10, 5, 'up');
await settle(setup, 260);
const afterUp = geometry(scrollRef.current);
console.log('frame after one wheel-up:\n' + setup.captureCharFrame().split('\n').slice(0, 4).join('\n'));
check('a wheel-up moves the window off the tail', afterUp.top < initial.max, `top ${afterUp.top} / max ${afterUp.max}`);
check('and it stays parked for 260 ms of live tail pin', afterUp.top < afterUp.max, `top ${afterUp.top} / max ${afterUp.max}`);

/* 2. New content arrives while parked — the exact case that used to snap the
 *    window back (renderer sticky follow re-pinning on layout). */
const parkedAt = afterUp.top;
messages = [...messages, turn(14, 'the answer streams and a tool result lands under it '), turn(15, 'more ')];
paint();
await settle(setup, 320);
const afterGrowth = geometry(scrollRef.current);
check('new content does not drag a parked window back to the tail', afterGrowth.top < afterGrowth.max, `top ${afterGrowth.top} / max ${afterGrowth.max}`);
check('the parked offset is preserved, not just any off-tail value', Math.abs(afterGrowth.top - parkedAt) <= 1, `was ${parkedAt}, now ${afterGrowth.top}`);

/* 3. Coming back down re-arms follow once the window reaches the tail. */
for (let i = 0; i < 40; i++) await setup.mockMouse.scroll(10, 5, 'down');
await settle(setup, 320);
const afterDown = geometry(scrollRef.current);
check('wheeling back down lands on the tail', afterDown.top >= afterDown.max - 1, `top ${afterDown.top} / max ${afterDown.max}`);

/* 4. Re-armed means re-armed: the next burst follows the tail again. */
messages = [...messages, turn(16, 'a long closing paragraph that adds rows '), turn(17)];
paint();
await settle(setup, 320);
const afterResume = geometry(scrollRef.current);
check('a re-armed window follows the tail again', afterResume.top >= afterResume.max - 1, `top ${afterResume.top} / max ${afterResume.max}`);

/* 5. The keyboard path still parks and re-arms (PgUp/PgDn/Home/End). The mock
 *    keys table has no PgUp name, so the terminal sequence is sent as-is. */
await setup.mockInput.pressKey('\x1b[5~');
await settle(setup, 220);
const afterPgUp = geometry(scrollRef.current);
check('PgUp parks the window', afterPgUp.top < afterPgUp.max, `top ${afterPgUp.top} / max ${afterPgUp.max}`);
await setup.mockInput.pressKey('\x1b[F');
await settle(setup, 220);
const afterEnd = geometry(scrollRef.current);
check('End returns to the tail', afterEnd.top >= afterEnd.max - 1, `top ${afterEnd.top} / max ${afterEnd.max}`);

root.unmount();
await setup.dispose();

console.log(`\n${fail === 0 ? 'OK' : 'FAILED'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
