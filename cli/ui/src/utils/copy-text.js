/* What the Copy view and `/copy` hand over — the transcript's own words, never
 * the frame around them.
 *
 * Owner, 2026-12-16: "we need to fix my copy in cli to stay in output grids it
 * copies all other stuff garbage from side panels and middle panels catches all
 * bs". Ctrl+C already scopes a drag to the transcript (utils/selection.js), but
 * a terminal's OWN drag-select copies screen cells, and on a split screen those
 * cells include the LiveSidebar's rails and the activity panel's border welded
 * onto the same rows. No amount of filtering the TUI selection can fix that,
 * because the text never came through the TUI at all.
 *
 * So this module produces the transcript as a STRING, independent of geometry.
 * Two surfaces use it:
 *
 *   - the full-screen Copy view (components/CopyScreen.jsx) paints only that
 *     string, with no panels on screen — a native drag there can only ever
 *     select transcript text;
 *   - `/copy last|cmd|all` puts it on the clipboard directly, with no selection
 *     and no screen involved at all.
 *
 * What is included is what the transcript shows as CONTENT: the operator's
 * messages, the assistant's answers, each tool call as the command it ran, and
 * that call's output. Reasoning (`thinking`) is left out on purpose — the copy
 * view says so — and so is every label row, rail, border and spinner.
 */
import { cleanSelectionText } from './selection.js';

/* Argument keys that hold something the operator would paste into a shell. */
const COMMAND_KEYS = ['command', 'cmd', 'cmdline', 'script', 'code', 'shell'];

const roleLabel = (role) => {
  if (role === 'assistant') return 'HAKSTER-AI';
  if (role === 'user') return 'you';
  if (role === 'system') return 'notice';
  return role ? String(role) : 'note';
};

/** One argument value, whole — a copy must never carry the card's clipped
 *  `…` form, because a truncated command does not run. */
function valueText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** The command a tool call ran, or '' when the call carries no shell command. */
export function commandOf(tool) {
  if (!tool) return '';
  const args = tool.args;
  if (typeof args === 'string') return args.trim();
  if (Array.isArray(args)) return args.filter((a) => typeof a === 'string').join(' ').trim();
  if (args && typeof args === 'object') {
    for (const key of COMMAND_KEYS) {
      const v = args[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  return '';
}

/** The call as the operator would re-run it: `name k=v …`, values whole. */
export function toolCallText(tool) {
  const name = (tool && tool.name) || 'tool';
  const args = tool && tool.args;
  if (args === null || args === undefined) return name;
  if (typeof args === 'string') return args.trim() ? `${name} ${args.trim()}` : name;
  if (Array.isArray(args)) return [name, ...args.map(valueText)].filter(Boolean).join(' ');
  if (typeof args === 'object') {
    // A single command-ish argument reads as the command, not as `command=…`.
    const command = commandOf(tool);
    if (command) return `${name} ${command}`;
    const parts = Object.keys(args).map((k) => `${k}=${valueText(args[k])}`);
    return parts.length ? `${name} ${parts.join(' ')}` : name;
  }
  return `${name} ${String(args)}`;
}

/** A tool call and what it printed, as plain lines. No rails, no spinner. */
export function toolLines(tool) {
  const out = [`$ ${toolCallText(tool)}`];
  const pending = !tool || tool.result === null || tool.result === undefined;
  if (pending) {
    out.push('  (no result yet)');
    return out;
  }
  const body = cleanSelectionText(String(tool.result));
  if (!body) {
    out.push('  (no output)');
    return out;
  }
  for (const line of body.split('\n')) out.push(line ? `  ${line}` : '');
  return out;
}

/** One turn as text: whose it was, then its blocks in the order they happened. */
export function messageToText(message) {
  if (!message) return '';
  const blocks = [];
  const push = (value) => {
    const text = cleanSelectionText(String(value == null ? '' : value));
    if (text) blocks.push(text);
  };
  const rounds = Array.isArray(message.rounds) && message.rounds.length ? message.rounds : null;
  if (rounds) {
    for (const round of rounds) {
      if (!round) continue;
      if (round.steer) push(`↳ steer: ${round.steer}`);
      if (round.text) push(round.text);
      for (const tool of (Array.isArray(round.tools) ? round.tools : [])) {
        blocks.push(toolLines(tool).join('\n'));
      }
    }
  } else {
    if (message.steer) push(`↳ steer: ${message.steer}`);
    if (message.text) push(message.text);
    for (const tool of (Array.isArray(message.tools) ? message.tools : [])) {
      blocks.push(toolLines(tool).join('\n'));
    }
  }
  if (!blocks.length) return '';
  return [roleLabel(message.role), ...blocks].join('\n\n');
}

/** The whole transcript as text, newest kept when it is longer than `maxLines`.
 *  A cut is stated with the real number, never silently made (§10). */
export function copyTextFromMessages(messages, { maxLines = 6000 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const blocks = [];
  for (const message of list) {
    const text = messageToText(message);
    if (text) blocks.push(text);
  }
  let text = blocks.join('\n\n');
  if (!text) return '';
  const lines = text.split('\n');
  if (lines.length > maxLines) {
    const dropped = lines.length - maxLines;
    text = [`… ${dropped} earlier line(s) not shown`, ...lines.slice(dropped)].join('\n');
  }
  return text;
}

/** The newest answer, verbatim — what "copy the reply" means. */
export function lastReplyText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.role !== 'assistant') continue;
    const rounds = Array.isArray(m.rounds) && m.rounds.length ? m.rounds : null;
    const texts = rounds
      ? rounds.map((r) => cleanSelectionText(String((r && r.text) || ''))).filter(Boolean)
      : [cleanSelectionText(String(m.text || ''))].filter(Boolean);
    if (texts.length) return texts.join('\n\n');
  }
  return '';
}

/** The newest command any tool ran, bare and complete — pasteable as it is. */
export function lastCommandText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || m.role !== 'assistant') continue;
    const rounds = Array.isArray(m.rounds) && m.rounds.length ? m.rounds : null;
    const tools = rounds
      ? rounds.flatMap((r) => (Array.isArray(r && r.tools) ? r.tools : []))
      : (Array.isArray(m.tools) ? m.tools : []);
    for (let j = tools.length - 1; j >= 0; j -= 1) {
      const command = commandOf(tools[j]);
      if (command) return command;
    }
  }
  return '';
}
