import React from 'react';
import { TextAttributes } from '@opentui/core';
import { BrandLine } from './HeroLogo.jsx';
import { gutterChar, overflows } from '../utils/panel-scroll.js';

/* VaultScreen — the full-screen vault: passwords and API keys, entered over
 * the whole terminal instead of in a box under the transcript.
 *
 * Owner, 2026-12-16: "it should prompt pop out menu overlay over screen in
 * guake terminal to let me enter passwords for agents hakster etc". The old
 * windows were drawn inline in the main column with `flexShrink: 0`, below the
 * ad rail and the transcript. In a Guake drop-down — a short terminal — that
 * column is already over its height budget, so the prompt was pushed off the
 * bottom or squeezed to nothing: the operator asked for a window and got a
 * clipping problem. OpenTUI layouts every child in document order with no
 * z-index, so the honest full-screen overlay is a render branch that REPLACES
 * the body while it is open (the same technique the /menu popout and the
 * decode splash use). That is what this component is: it fills the terminal
 * edge to edge, and closing it gives the session back with every piece of
 * state intact, because App only switches which JSX it returns.
 *
 * Two modes, one frame:
 *   - `rows` set   → the menu: what can be entered, with set / not-set state.
 *                    Nothing here is a value — a name, a purpose and whether
 *                    the name is present (§9, §23).
 *   - `children`   → the actual masked prompt (SecretPrompt / the approval
 *                    password window), centred inside the same frame.
 */

const clip = (s, n) => {
  const t = String(s == null ? '' : s);
  if (n <= 0) return '';
  return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1))}…`;
};

export default function VaultScreen({
  width = 100,
  height = 30,
  title = 'vault · this box',
  file = '',
  mode = null,
  rows = null,
  selectable = null,
  selected = 0,
  children = null,
  footer = '',
}) {
  const w = Math.max(28, Number(width) || 100);
  const h = Math.max(12, Number(height) || 30);
  const inner = Math.max(10, w - 4);

  // Border 2 + brand 1 + file line 1 + footer 1 = 5; the list/body gets the
  // rest. A very short terminal still gets a usable list rather than zero rows.
  const bodyRows = Math.max(4, h - 6);

  const list = Array.isArray(rows) ? rows : null;
  const pick = Array.isArray(selectable) && selectable.length
    ? selectable
    : list
      ? list.map((_, i) => i).filter((i) => !list[i] || !list[i].header)
      : [];
  const selRow = pick.length ? pick[Math.min(Math.max(0, selected), pick.length - 1)] : 0;
  const start = list
    ? Math.max(0, Math.min(selRow - Math.floor(bodyRows / 2), Math.max(0, list.length - bodyRows)))
    : 0;
  const shown = list ? list.slice(start, start + bodyRows) : [];
  const gutterOn = list ? overflows(list.length, bodyRows) : false;
  const bodyW = Math.max(8, inner - (gutterOn ? 1 : 0));
  const compact = bodyW < 56;

  return (
    <box
      style={{
        width: w,
        height: h,
        flexDirection: 'column',
        border: true,
        borderStyle: 'rounded',
        borderColor: '#00ff41',
        paddingLeft: 1,
        paddingRight: 1,
        overflow: 'hidden',
      }}
    >
      <BrandLine width={inner} subtitle={title} />
      <text fg="gray">
        {clip(
          file
            ? `${file}${mode ? ` · mode ${mode}` : ''} · values never shown`
            : 'values never shown · written mode 600',
          inner,
        )}
      </text>

      {list ? (
        <box style={{ width: inner, flexDirection: 'column', flexGrow: 1, overflow: 'hidden' }}>
          {shown.map((row, i) => {
            const index = start + i;
            if (row && row.header) {
              return (
                <text key={`h${index}`} fg="cyan" attributes={TextAttributes.BOLD}>
                  {clip(row.header, bodyW)}
                </text>
              );
            }
            const active = index === selRow;
            const stateText = row && row.state ? String(row.state) : '';
            const stateFg = row && row.stateFg ? row.stateFg : 'gray';
            const labelW = compact ? bodyW : Math.max(10, bodyW - 30);
            return (
              <box key={`r${index}`} style={{ width: bodyW, flexDirection: 'row', flexShrink: 0 }}>
                {gutterOn ? <text fg="gray">{gutterChar(index, bodyRows, list.length, start)}</text> : null}
                <text fg={active ? 'yellow' : row && row.set ? 'white' : 'gray'} attributes={active ? TextAttributes.BOLD : 0}>
                  {clip(`${active ? '▸ ' : '  '}${row ? row.label : ''}`, labelW)}
                </text>
                {compact || !stateText ? null : (
                  <text fg={stateFg}>{clip(`  ${stateText}`, Math.max(0, bodyW - labelW - 1))}</text>
                )}
              </box>
            );
          })}
        </box>
      ) : (
        <box
          style={{
            width: inner,
            flexGrow: 1,
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
          }}
        >
          {children}
        </box>
      )}

      <text fg="gray">{clip(footer || '↑↓ move · enter select · esc close', inner)}</text>
    </box>
  );
}
