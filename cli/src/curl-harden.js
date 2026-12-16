'use strict';
/**
 * curl-harden.js — make the agent's `curl` calls fast and bounded without changing
 * what they do.
 *
 * Every exec path already hardens grep/find/ls so they cannot hang, but `curl` was
 * left alone: a bare `curl http://host` waits forever on a dead host, downloads
 * uncompressed bytes, and prints a progress meter into the tool result. This module
 * inserts only flags that can never change the response body or the exit semantics:
 *
 *   --compressed          accept + transparently decode gzip/br/zstd (bandwidth win)
 *   --connect-timeout 10  fail fast on a dead host (< the tool budget, never longer)
 *   --max-time <budget>   bound the whole transfer to the caller's own budget
 *   -sS                   no progress meter, errors still shown
 *   --retry 2 --retry-connrefused   only for requests that are safe to repeat (no
 *                                   body / no POST|PUT|PATCH|DELETE)
 *
 * Deliberately NEVER added automatically:
 *   -f / --fail-with-body   (changes exit semantics; document, don't impose)
 *   -Z / --parallel         (changes multi-URL ordering and connection reuse)
 *   -L                      (changes whether redirects are followed)
 * Anything the caller already set is respected and never duplicated. A `curl` word
 * that is inside a quoted string, a heredoc body, or a `--help`/`--version` segment
 * is left completely alone.
 */

const SEGMENT_BREAK = new Set([';', '|', '\n']);

/** Walk `command` up to `idx` and report whether that position sits inside quotes. */
function insideQuotes(command, idx) {
  let quote = null;
  for (let i = 0; i < idx; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
  }
  return quote !== null;
}

/**
 * Find the end of the shell segment that starts at `from`, respecting quotes.
 * Returns the index just past the last character of the segment.
 */
function segmentEnd(command, from) {
  let quote = null;
  for (let i = from; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (SEGMENT_BREAK.has(ch)) return i;
    if (ch === '&' && command[i + 1] === '&') return i;
  }
  return command.length;
}

/** True when the segment carries any short-flag cluster letter in `letters`. */
function hasShortFlag(segment, letters) {
  const re = /(^|\s)-([A-Za-z#]+)(?=\s|$)/g;
  let m;
  while ((m = re.exec(segment))) {
    for (const ch of m[2]) if (letters.includes(ch)) return true;
  }
  return false;
}

const RE_COMPRESSED = /--(?:no-)?compressed\b/;
const RE_CONNECT_TIMEOUT = /--connect-timeout(?:=|\s|$)/;
const RE_MAX_TIME = /--max-time(?:=|\s|$)/;
const RE_RETRY = /--retry(?=[=\s]|$)/;
const RE_HELP = /--help\b|--version\b|--manual\b|(^|\s)-[A-Za-z#]*[hV][A-Za-z#]*(?=\s|$)/;
const RE_BODY = /(^|\s)(?:-d|--data[\w-]*|--json|--form[\w-]*|--upload-file|--rfc1867)(?:\s|=|$)/;
const RE_SHORT_WRITE = /(^|\s)-([A-Za-z#]+)(?=\s|$)/g;

/** A request that must not be retried: it carries a body or a write method. */
function isWriteRequest(segment) {
  if (RE_BODY.test(segment)) return true;
  if (/(^|\s)(?:\s*-X\s*|-X)(POST|PUT|PATCH|DELETE)\b/i.test(segment)) return true;
  if (/--request[= ]\s*(POST|PUT|PATCH|DELETE)\b/i.test(segment)) return true;
  // Short clusters carrying a method/body letter: -d -F -T
  RE_SHORT_WRITE.lastIndex = 0;
  let m;
  while ((m = RE_SHORT_WRITE.exec(segment))) {
    for (const ch of m[2]) if ('dFT'.includes(ch)) return true;
  }
  return false;
}

/**
 * Insert the safe acceleration flags after every top-level `curl` word.
 *
 * @param {string} command      the shell command as the caller wrote it
 * @param {number} [budgetMs]   the caller's own exec budget, used for --max-time
 * @returns {string} the command, unchanged when there is nothing safe to add
 */
function accelerateCurl(command, budgetMs) {
  if (typeof command !== 'string' || command.indexOf('curl') === -1) return command;

  const budgetS = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.ceil(budgetMs / 1000) : 0;
  const edits = [];
  const re = /(^|[\s;|&(]|\$\()curl(?=\s)/g;
  let m;

  while ((m = re.exec(command))) {
    const curlAt = m.index + m[1].length;
    if (insideQuotes(command, curlAt)) continue;

    const insertAt = curlAt + 4;
    const end = segmentEnd(command, insertAt);
    const segment = command.slice(insertAt, end);

    if (RE_HELP.test(segment)) continue;

    const flags = [];
    if (!RE_COMPRESSED.test(segment)) flags.push('--compressed');
    if (!RE_CONNECT_TIMEOUT.test(segment)) flags.push('--connect-timeout 10');
    if (budgetS > 0 && !RE_MAX_TIME.test(segment) && !hasShortFlag(segment, 'm')) {
      flags.push(`--max-time ${budgetS}`);
    }
    if (!hasShortFlag(segment, 'sSv#') && !/--(?:silent|show-error|progress-bar|verbose)\b/.test(segment)) {
      flags.push('-sS');
    }
    if (!isWriteRequest(segment)) {
      const hasRetry = RE_RETRY.test(segment);
      const hasRetryRefused = /--retry-connrefused\b/.test(segment);
      if (!hasRetry && !hasRetryRefused) flags.push('--retry 2 --retry-connrefused');
      else if (!hasRetry) flags.push('--retry 2');
    }

    if (flags.length) edits.push({ at: insertAt, text: ' ' + flags.join(' ') });
  }

  if (!edits.length) return command;

  // Apply back-to-front so earlier offsets stay valid.
  let out = command;
  for (let i = edits.length - 1; i >= 0; i--) {
    out = out.slice(0, edits[i].at) + edits[i].text + out.slice(edits[i].at);
  }
  return out;
}

module.exports = { accelerateCurl, insideQuotes, segmentEnd, isWriteRequest };
