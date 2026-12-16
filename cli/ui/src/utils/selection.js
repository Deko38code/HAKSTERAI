/* What Ctrl+C actually copies — the operator's own text, not the frame around it.
 *
 * The TUI holds the mouse for its own drag selection, so Ctrl+C hands
 * `renderer.getSelection().getSelectedText()` to the clipboard. OpenTUI builds
 * that string from EVERY selectable text renderable inside the drag's bounding
 * box: rows are collected, same-row segments are joined with "" (no separator),
 * and rows are joined with "\n". Nothing is filtered.
 *
 * So a drag that sweeps a wrapped command and runs even one column past the
 * transcript picks up whatever the LiveSidebar, the composer hint row or the
 * status bar draws on those same rows, welded straight onto the command. Pasted
 * into a shell it is garbage — the exact report that produced this file.
 *
 * Owner, 2026-12-06: "fix the copy fuction in this cli picks up garbage when
 * copying commands to store keys". Two rules fix it, and neither changes what
 * the operator sees selected on screen:
 *
 *  1. SCOPE — when the selection touches the transcript, only renderables
 *     inside the transcript box are copied. A selection made entirely
 *     elsewhere (the result pane, the sidebar) still copies its own text.
 *  2. CLEAN — escape sequences, box/rail glyphs and the card's own label row
 *     (`HAKSTER-AI · 2.1s`) are chrome, not content, and are dropped.
 *
 * Wrapping is already handled upstream: OpenTUI's text buffer rejoins soft
 * wrapped visual lines back into the logical line, so a command that wraps is
 * copied as one line. This module never re-wraps or re-truncates anything.
 */

/* Terminal control sequences — CSI, OSC, DCS and short escapes. Same shape the
 * paste side strips (utils/paste.js), because a copy can carry either. */
const ANSI = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
/* C0/C1 controls, except tab and newline. */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/* A line that is only frame: rails, corners, fill characters, dots. Copying it
 * would paste a row of `│` into the operator's shell. */
const DECORATION_ONLY = /^[\s│┃║┆┇╎╏|¦▏▕─━═╭╮╰╯┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬█▌▐░▒▓▄▀▬●•·…]+$/u;

/* A card's own header row. It names whose turn it is and how long it took —
 * useful on screen, garbage in a shell. Only a line that is EXACTLY that is
 * dropped; prose that happens to mention HAKSTER-AI is untouched. */
const CARD_LABEL = /^(?:HAKSTER-AI|you|system)(?:\s+·\s+[\d.]+\s*(?:ms|s|m|h)(?:\s+\d+\s*s)?)?$/;

/** Strip chrome from one copied block of text. Pure — no renderer needed. */
export function cleanSelectionText(text) {
  const lines = String(text == null ? '' : text)
    .replace(ANSI, '')
    .replace(CONTROL, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .filter((line) => !DECORATION_ONLY.test(line))
    .filter((line) => !CARD_LABEL.test(line.trim()));
  while (lines.length && lines[0] === '') lines.shift();
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

/** Is `node` the root, or inside it? Walked by parent pointer. */
export function isWithin(node, root) {
  if (!root) return false;
  let cur = node;
  for (let depth = 0; cur && depth < 500; depth += 1) {
    if (cur === root) return true;
    cur = cur.parent;
  }
  return false;
}

/** The same row/column rejoin OpenTUI's own Selection.getSelectedText() does,
 *  but over an explicit list — so the caller controls which renderables may
 *  contribute. Kept byte-compatible with it: sort by y then x, split each
 *  renderable's selection on "\n", group by absolute row, order each row by x,
 *  join same-row segments with "" (no separator), rows with "\n". */
export function joinedSelectionText(renderables) {
  const byRow = new Map();
  const list = (Array.isArray(renderables) ? renderables : [])
    .filter((r) => r && !r.isDestroyed)
    .slice()
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  for (const r of list) {
    const text = typeof r.getSelectedText === 'function' ? r.getSelectedText() : '';
    if (!text) continue;
    String(text).split('\n').forEach((line, index) => {
      const y = r.y + index;
      const row = byRow.get(y) || [];
      row.push({ x: r.x, text: line });
      byRow.set(y, row);
    });
  }
  return [...byRow.entries()]
    .sort(([leftY], [rightY]) => leftY - rightY)
    .map(([, row]) => row.sort((left, right) => left.x - right.x).map((seg) => seg.text).join(''))
    .join('\n');
}

/** Did a selection reach `root` at all? A drag released over a side panel is
 *  that panel's own copy and must keep behaving exactly as it did; only a drag
 *  that touched the transcript is ours to auto-copy. */
export function selectionTouches(selection, root) {
  if (!selection || !root) return false;
  const all = Array.isArray(selection.selectedRenderables) ? selection.selectedRenderables : [];
  return all.some((r) => isWithin(r, root));
}

/** Keep a live drag inside the grids.
 *
 *  OpenTUI starts a selection on the clicked text's own PARENT box and, on
 *  every drag step that leaves the current container, pushes that container's
 *  parent (`updateSelection` → `selectionContainers.push(parentContainer)`).
 *  That is correct for a generic app and wrong here: one drag past the right
 *  edge climbs transcript → column → root and the highlight covers whatever
 *  the side panel drew on those rows. Owner, 2026-12-16: "make when i hold
 *  shift it stays in lines and grids and copy's whats hi lighted".
 *
 *  So once the transcript is in the container chain, everything above it is
 *  dropped and the walk is re-run — the selection can never cover a panel.
 *  A drag that never reached the transcript (a sidebar, the result pane) has
 *  no transcript in its chain and is left byte-for-byte alone.
 */
export function clampSelectionContainers(renderer, root) {
  if (!renderer || !root) return false;
  const containers = Array.isArray(renderer.selectionContainers) ? renderer.selectionContainers : null;
  if (!containers || !containers.length) return false;
  const at = containers.indexOf(root);
  if (at === -1 || at === containers.length - 1) return false;
  renderer.selectionContainers = containers.slice(0, at + 1);
  if (typeof renderer.notifySelectablesOfSelectionChange === 'function') {
    renderer.notifySelectablesOfSelectionChange();
  }
  return true;
}

/** What Ctrl+C should put on the clipboard.
 *
 * `root` is the transcript box. When the drag touches it, only transcript
 * renderables are copied; a selection that never enters the transcript keeps
 * OpenTUI's own text so copying from a side panel still works exactly as
 * before. Either way the result is cleaned of chrome.
 */
export function selectionText(selection, root) {
  const raw = selection && typeof selection.getSelectedText === 'function'
    ? selection.getSelectedText() || ''
    : '';
  if (!selection || !root) return cleanSelectionText(raw);
  const all = Array.isArray(selection.selectedRenderables) ? selection.selectedRenderables : [];
  const own = all.filter((r) => isWithin(r, root));
  if (!own.length) return cleanSelectionText(raw);
  return cleanSelectionText(joinedSelectionText(own));
}
