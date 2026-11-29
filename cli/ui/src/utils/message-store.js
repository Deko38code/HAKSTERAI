/* message-store — the bounds on what the transcript keeps in memory.
 *
 * Owner, 2026-11-29 ("go fix anomaly"): a TUI left running for hours reached
 * 990 MB RSS (929 MB of it anonymous JS heap, another 698 MB swapped) while the
 * screen drew at most the newest 40 turns. Three things made that possible, and
 * this module removes all three:
 *
 *   1. NOTHING WAS EVER TRIMMED. `messages` only ever grew — one entry per turn,
 *      every tool result kept verbatim. A long session's whole working history
 *      stayed live in the heap long after it had scrolled out of the window
 *      (Transcript mounts `MAX_TURNS` = 40 turns; the store had no cap at all).
 *   2. RESULTS WERE STORED WHOLE. A card draws the first 3 lines of a result
 *      (`RESULT_LINES`); the store kept the entire build log / `pm2 logs` dump /
 *      file read beside it, for the rest of the session.
 *   3. ABANDONED CALLS NEVER SETTLED. A call whose run was killed kept
 *      `result: null`, so its row span a spinner — 300 ms — for the life of the
 *      process: a permanent repaint per abandoned call.
 *
 * The rules here are deliberately conservative, and they never hide a cut: a
 * trimmed result carries an explicit marker saying how much was removed, and an
 * abandoned call is settled as a stated error rather than a silent success.
 * Nothing is invented — every figure in a marker is the real difference.
 */

/** How many turns the store keeps. The window draws the newest 40; this is a
 *  deep scrollback for it, not a history log. Everything older is counted in
 *  the transcript's "earlier turns" row (the hook reports it), so the number on
 *  screen stays truthful even after the store has been trimmed. */
export const MAX_MESSAGES = 120;

/** The largest result one call may store while its own run is live — the ▶
 *  Result pane can scroll this, so it stays generous (256 KB is thousands of
 *  lines more than a terminal can show). */
export const RESULT_MAX_CHARS = 262144;

/** What an older result is compacted to when the next run starts. The card
 *  draws 3 lines; 12 KB is ~150 lines of head plus tail. */
export const OLD_RESULT_KEEP = 12000;

/** The stated result for a call whose run ended before the tool answered. It
 *  starts with `Error:` so the card draws it red — a call that never returned
 *  is not a success (§10, §13). */
export const STALE_RESULT = 'Error: no result — the run ended before this call returned';

/**
 * Trim `text` to at most `keep` characters, keeping the head and the tail and
 * stating in the middle exactly how much was removed.
 *
 * The returned string is never longer than `keep`, which makes it idempotent: a
 * second pass over an already-trimmed value changes nothing.
 */
export function clampResult(text, keep = RESULT_MAX_CHARS) {
  const s = String(text == null ? '' : text);
  const limit = Number(keep);
  if (!Number.isFinite(limit) || limit <= 0 || s.length <= limit) return s;
  // The marker's own length is part of the budget, so the result fits exactly.
  const marker = `\n… [${s.length - limit} chars trimmed from this output]\n`;
  if (marker.length >= limit) return s.slice(0, limit);
  const room = limit - marker.length;
  const head = Math.ceil(room * 0.75);
  const tail = room - head;
  return `${s.slice(0, head)}${marker}${tail > 0 ? s.slice(s.length - tail) : ''}`;
}

/** Settle every call that is still waiting, in the flat list and in its round.
 *  Called at the start of a new run: by then the previous run is over, so a call
 *  with no result can never receive one. */
export function settleStaleCalls(message) {
  const m = message || {};
  const stale = (t) => (t && (t.result === null || t.result === undefined)
    ? { ...t, result: STALE_RESULT, ms: t.ms != null ? t.ms : null, settledLate: true }
    : t);
  let touched = false;
  const tools = Array.isArray(m.tools)
    ? m.tools.map((t) => {
      const next = stale(t);
      if (next !== t) touched = true;
      return next;
    })
    : m.tools;
  const rounds = Array.isArray(m.rounds)
    ? m.rounds.map((r) => {
      if (!r || !Array.isArray(r.tools) || !r.tools.length) return r;
      let changed = false;
      const rt = r.tools.map((t) => {
        const next = stale(t);
        if (next !== t) changed = true;
        return next;
      });
      if (!changed) return r;
      touched = true;
      return { ...r, tools: rt };
    })
    : m.rounds;
  return touched ? { ...m, tools, rounds } : m;
}

/** Compact one turn for retention: settle an abandoned call and clamp every
 *  stored result to `keep` characters. Returns the same object when nothing
 *  needed to change, so a session's re-map costs no allocations per turn. */
export function compactMessage(message, keep = OLD_RESULT_KEEP) {
  const settled = settleStaleCalls(message);
  const m = settled || {};
  const trim = (t) => {
    if (!t || typeof t.result !== 'string') return t;
    const next = clampResult(t.result, keep);
    return next === t.result ? t : { ...t, result: next };
  };
  let touched = false;
  const tools = Array.isArray(m.tools)
    ? m.tools.map((t) => {
      const next = trim(t);
      if (next !== t) touched = true;
      return next;
    })
    : m.tools;
  const rounds = Array.isArray(m.rounds)
    ? m.rounds.map((r) => {
      if (!r || !Array.isArray(r.tools) || !r.tools.length) return r;
      let changed = false;
      const rt = r.tools.map((t) => {
        const next = trim(t);
        if (next !== t) changed = true;
        return next;
      });
      if (!changed) return r;
      touched = true;
      return { ...r, tools: rt };
    })
    : m.rounds;
  if (!touched) return settled || message;
  return { ...m, tools, rounds };
}

/** Keep the newest `max` turns. Returns the list untouched when it already
 *  fits, so a short session allocates nothing. */
export function trimMessages(list, max = MAX_MESSAGES) {
  const arr = Array.isArray(list) ? list : [];
  if (!Number.isFinite(max) || max <= 0 || arr.length <= max) return arr;
  return arr.slice(arr.length - max);
}
