import React from 'react';
import { TextAttributes } from '@opentui/core';
import { barCells, barColor, smartLabel, meterArrow, arrowColor } from '../../../smartness.mjs';

/* SystemPanel — the old CLI's SMARTNESS / AUTOLEARN row, plus the two readings
 * it carried elsewhere: the context-window bar (Ink TUI status row) and the
 * 13-code-file guard count (agent `IMPORTANT_FILES`, shown "13/13 files").
 *
 * One pinned row above the composer. Every value is real: the meters come from
 * the live tool stream, context from the server's token count, the file count
 * from existsSync on this checkout. A missing guard file turns the count red.
 *
 * The row is ONE `<text>` with inline `<span>`s so it can only ever be one
 * line — sibling text nodes would become separate Yoga columns, and an
 * overflowing one would wrap and push the composer off screen.
 */
const clip = (s, n) => {
  const t = String(s == null ? '' : s);
  return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1))}…`;
};

export default function SystemPanel({ width = 100, meters = null, ctxUsed = 0, ctxMax = 1, host = null }) {
  const w = Math.max(24, Number(width) || 80);
  const score = Math.max(0, Math.min(100, Math.round(Number(meters && meters.score) || 0)));
  const points = Math.max(0, Math.round(Number(meters && meters.points) || 0));
  const delta = Number(meters && meters.delta) || 0;
  // The autolearn arrow reads the POINT movement, not the score's: the score is
  // clamped 0–100, so once it sits at 100 a successful tool still earns points
  // while the score delta reads 0 and the arrow would lie (◆). The bar is the
  // scale; no second percentage (owner, 2026-11-24: "a dupe % i already had
  // one up top").
  const pointsDelta = Number(meters && meters.pointsDelta) || 0;
  const ptsArrow = meterArrow(pointsDelta);
  const ptsArrowColor = arrowColor(pointsDelta);
  const ctxPct = ctxMax > 0 ? Math.max(0, Math.min(100, Math.round((Number(ctxUsed) || 0) / ctxMax * 100))) : 0;
  const arrow = meterArrow(delta);
  const arrowColorFg = arrowColor(delta);
  // The file-guard count lives in the header (always visible, every view), so
  // it is not repeated here.

  // Host vitals (owner: "hes not checking cpu etc"). Same row, own segment.
  const cpuPct = host && host.cpuPct != null ? host.cpuPct : null;
  const memPct = host && host.memPct != null ? host.memPct : null;
  const swapPct = host && host.swapPct != null ? host.swapPct : null;
  // cpu follows the header meter's one rule — red only above 75 %, green
  // otherwise (owner, 2026-12-07); ram and swap keep their own thresholds.
  const heat = (p) => (p == null ? 'gray' : p > 85 ? 'red' : p > 60 ? 'yellow' : 'green');
  const heatCpu = (p) => (p == null ? 'gray' : p > 75 ? 'red' : 'green');
  const hostTxt = cpuPct == null && memPct == null
    ? ''
    : `cpu ${cpuPct == null ? '—' : `${cpuPct}%`}  ram ${memPct == null ? '—' : `${memPct}%`}  swap ${swapPct == null ? '—' : `${swapPct}%`}`;

  const sc = barCells(score, 100, 12);
  const ac = barCells(points, 100, 10);
  const cc = barCells(ctxPct, 100, 8);

  // Three widths: full bars, bars-less labels, and a terse line for narrow
  // panels. Pick the richest one that provably fits, so the row never wraps.
  // The autolearn segment is measured from the string it renders (points + its
  // own arrow + its percent + the label) so the fit test can never be stale.
  const ptsSeg = ` ${points}p${ptsArrow} autolearn   `;
  const fullLen = 3 + 12 + 13 + 3 + 2 + 10 + ptsSeg.length + 3 + 4 + 8 + 7 + (hostTxt ? hostTxt.length + 3 : 0);
  const hostShort = cpuPct == null && memPct == null ? '' : `  cpu ${cpuPct == null ? '—' : `${cpuPct}%`} ram ${memPct == null ? '—' : `${memPct}%`}`;
  const compact = `🧠 ${score}% ${arrow} ${smartLabel(score)}  ✦ ${points}p${ptsArrow} autolearn  ctx ${ctxPct}%${hostShort}`;
  const terse = `🧠 ${score}% ✦ ${points}p${ptsArrow} ctx ${ctxPct}%${hostShort}`;

  if (fullLen <= w) {
    return (
      <box style={{ width: w, flexDirection: 'column', flexShrink: 0, paddingLeft: 1, paddingRight: 1 }}>
        <text>
          <span fg={barColor('smart', score)} attributes={TextAttributes.BOLD}>{'🧠 '}</span>
          <span fg={barColor('smart', score)}>{'█'.repeat(sc.filled)}</span>
          <span fg="gray">{'░'.repeat(sc.empty)}</span>
          <span fg="white" attributes={TextAttributes.BOLD}>{` ${score}% `}</span>
          <span fg={arrowColorFg}>{arrow}</span>
          <span fg="gray">{` ${smartLabel(score)}`}</span>
          <span fg="gray">{'   '}</span>
          <span fg={barColor('points', points)} attributes={TextAttributes.BOLD}>{'✦ '}</span>
          <span fg={barColor('points', points)}>{'█'.repeat(ac.filled)}</span>
          <span fg="gray">{'░'.repeat(ac.empty)}</span>
          <span fg="white" attributes={TextAttributes.BOLD}>{` ${points}p`}</span>
          <span fg={ptsArrowColor}>{ptsArrow}</span>
          <span fg="gray">{' autolearn   '}</span>
          <span fg={ctxPct > 85 ? 'red' : ctxPct > 60 ? 'yellow' : 'green'}>{'ctx '}</span>
          <span fg={ctxPct > 85 ? 'red' : ctxPct > 60 ? 'yellow' : 'green'}>{'█'.repeat(cc.filled)}</span>
          <span fg="gray">{'░'.repeat(cc.empty)}</span>
          <span fg="white">{` ${ctxPct}%`}</span>
          {hostTxt ? <span fg="gray">{'   '}</span> : null}
          {hostTxt ? <span fg={heatCpu(cpuPct)}>{`cpu ${cpuPct == null ? '—' : `${cpuPct}%`}`}</span> : null}
          {hostTxt ? <span fg={heat(memPct)}>{`  ram ${memPct == null ? '—' : `${memPct}%`}`}</span> : null}
          {hostTxt ? <span fg={heat(swapPct)}>{`  swap ${swapPct == null ? '—' : `${swapPct}%`}`}</span> : null}
        </text>
      </box>
    );
  }

  return (
    <box style={{ width: w, flexDirection: 'column', flexShrink: 0, paddingLeft: 1, paddingRight: 1 }}>
      <text>
        <span fg={barColor('smart', score)} attributes={TextAttributes.BOLD}>{clip(compact.length <= w ? compact : terse, Math.max(10, w - 2))}</span>
      </text>
    </box>
  );
}
