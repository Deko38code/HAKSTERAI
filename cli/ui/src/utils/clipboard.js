/* Putting text on the operator's real clipboard, from inside the TUI.
 *
 * Ctrl+C in the dashboard uses this, and so does `/copy`. The old path called
 * `renderer.copyToClipboardOSC52()` alone: that returns false whenever the
 * terminal does not advertise OSC 52 (Guake, plain GNOME Terminal, several
 * xterm builds), so the notice said "copied" while nothing had reached the
 * clipboard at all.
 *
 * Order, most reliable first:
 *
 *   1. a native clipboard tool when the session has a display wayland → wl-copy,
 *      X11 → xclip, then xsel;
 *   2. OSC 52 — the only path that also works over SSH into a terminal that
 *      supports it;
 *   3. nothing. It says so instead of claiming a copy.
 *
 * There is deliberately NO file fallback. A transcript can contain a key or a
 * token, and writing screen text into a new file to fake a clipboard is exactly
 * what §23 forbids. When no clipboard is reachable the honest answer is "no
 * clipboard here — open the copy view and drag", which is what the caller
 * prints.
 */
import { execFileSync } from 'node:child_process';

/* A clipboard tool that hangs (no display socket, a wedged compositor) must not
 * hang the dashboard: this is short, and a failure just moves to the next way. */
const TOOL_TIMEOUT = 1200;

function feed(cmd, args, text) {
  try {
    execFileSync(cmd, args, {
      input: text,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: TOOL_TIMEOUT,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** Copy `text`, returning what actually happened — never an assumed success. */
export function copyToClipboard(renderer, text) {
  const body = String(text == null ? '' : text);
  if (!body) return { ok: false, chars: 0, via: 'none', reason: 'nothing to copy' };

  if (process.env.WAYLAND_DISPLAY && feed('wl-copy', [], body)) {
    return { ok: true, chars: body.length, via: 'wl-copy', verified: true };
  }
  if (process.env.DISPLAY) {
    if (feed('xclip', ['-selection', 'clipboard'], body)) {
      return { ok: true, chars: body.length, via: 'xclip', verified: true };
    }
    if (feed('xsel', ['--clipboard', '--input'], body)) {
      return { ok: true, chars: body.length, via: 'xsel', verified: true };
    }
  }
  try {
    if (renderer && typeof renderer.copyToClipboardOSC52 === 'function') {
      const sent = renderer.copyToClipboardOSC52(body);
      if (sent !== false) {
        /* The renderer only reports that the sequence reached the pty. A
         * terminal with no OSC 52 handler — VTE before 0.78, which is what
         * Terminator and GNOME Terminal run on Mint 22 — swallows it silently,
         * and the capability probe answers 'unknown' there rather than
         * 'unsupported'. So this is an attempt, never a confirmed copy: only a
         * terminal that positively advertises OSC 52 earns `verified`. */
        const cap = renderer && renderer.capabilities ? renderer.capabilities.osc52_support : null;
        return { ok: true, chars: body.length, via: 'osc52', verified: cap === 'supported' };
      }
    }
  } catch {
    /* fall through to the honest failure */
  }
  return { ok: false, chars: 0, via: 'none', reason: 'no clipboard on this terminal' };
}
