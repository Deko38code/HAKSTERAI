import React from 'react';
import { TextAttributes } from '@opentui/core';

/* CopyScreen — the output grids, alone on the screen.
 *
 * Owner, 2026-12-16: "we need to fix my copy in cli to stay in output grids it
 * copies all other stuff garbage from side panels and middle panels catches all
 * bs". The garbage is weld-on: the operator drags in the TERMINAL, the terminal
 * copies screen cells, and on the normal split screen those cells are transcript
 * rows plus the LiveSidebar's `│` rails and the activity panel's `╭──╮` border
 * on the SAME rows. No TUI-side filtering can fix that, because the text never
 * travelled through the TUI.
 *
 * The fix is to remove the neighbours: while this view is open the body IS the
 * transcript, painted from a string (utils/copy-text.js), with no sidebar, no
 * activity panel, no composer and no card labels on screen. A drag here can
 * only ever reach transcript text, however far past the right edge it runs.
 *
 * Deliberately borderless: a rounded frame would put `│` and `╭` back into
 * every row, which is the exact thing being removed. The left gutter is a
 * single space of padding, harmless if a drag catches it.
 *
 * The view never lies about what it holds: it says how many lines it has and,
 * when the transcript was longer than the copy budget, that the oldest lines
 * were left out (stated by utils/copy-text.js with the real count, §10).
 */
const clip = (s, n) => {
  const t = String(s == null ? '' : s);
  if (n <= 0) return '';
  return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1))}…`;
};

export default function CopyScreen({
  width = 100,
  height = 30,
  text = '',
  lines = 0,
  empty = false,
  boxRef = null,
  note = '',
  footer = 'r refresh · ctrl+c copy all · esc close · drag selects text only — no shift needed',
}) {
  const w = Math.max(24, Number(width) || 100);
  const h = Math.max(8, Number(height) || 30);
  const inner = Math.max(10, w - 2);
  // Header row + footer row are ours; everything else is transcript.
  const bodyRows = Math.max(3, h - 2);
  const bodyW = Math.max(8, inner - 1);

  return (
    <box
      style={{
        width: w,
        height: h,
        flexDirection: 'column',
        paddingLeft: 1,
        overflow: 'hidden',
      }}
    >
      <box style={{ width: inner, flexDirection: 'row', justifyContent: 'space-between', flexShrink: 0 }}>
        <text fg="#00ff41" attributes={TextAttributes.BOLD}>
          {clip('⧉ Copy · output grids only', Math.max(12, inner - 34))}
        </text>
        <text fg="gray">
          {clip(`${lines} line${lines === 1 ? '' : 's'} · no panels, no rails`, Math.max(0, inner - 24))}
        </text>
      </box>

      <box ref={boxRef} style={{ width: inner, flexGrow: 1, flexDirection: 'column', overflow: 'hidden' }}>
        {empty ? (
          <text fg="gray">{clip('nothing here yet — the output grids fill as the agent runs', bodyW)}</text>
        ) : (
          <scrollbox
            style={{
              width: inner,
              height: bodyRows,
              flexGrow: 1,
              stickyScroll: true,
              stickyStart: 'bottom',
              scrollY: true,
              scrollX: false,
              viewportCulling: true,
            }}
          >
            {/* ONE text node: the whole copy is a single string, so there is no
                second renderable that a selection could stitch a label onto. */}
            <text fg="white">{text}</text>
          </scrollbox>
        )}
      </box>

      {/* The dashboard's notice row does not exist in this view, so the one
          thing worth reporting — what Ctrl+C actually did — is printed here.
          A failed copy says so; it never claims success (§10). */}
      <text fg={note && note.startsWith('✔') ? '#00ff41' : note ? 'yellow' : 'gray'}>
        {clip(note || footer, inner)}
      </text>
    </box>
  );
}
