'use strict';
/* ════════════════════════════════════════════════════════════════════════
 * Bot-delete guard — a bot is only ever ADDED, never deleted (CLAUDE.md §55).
 *
 * Owner (2026-11-30): "add rule that we never delete any bot only add".
 *
 * What is protected: the bot registries and their state —
 *
 *   server/data/ad-bots.json            ad-bot registry + settings
 *   server/data/kimchi-bot/**          Kimchi / coin bot watchlist + state
 *   server/data/telegram_chat_ids.json Telegram bot chat registry
 *   any *BOT_TOKEN* assignment in an env file
 *
 * The guard is a REFUSAL, never a rewrite (§11, §22.5): it returns a message
 * and touches nothing. Removing a token from an env file, a fleet slot, a
 * channel binding or a registry entry all count as deleting the bot; only the
 * owner, naming that exact bot, can retire one (§15).
 *
 * Additive work is untouched: adding a bot, adding a watchlist entry, adding a
 * chat id, appending to a registry — all pass.
 *
 * Used by both tool surfaces, directly after the self-config guard:
 *   cli/tools.js            — cliExecuteTool
 *   server/src/providers.js — executeAgentTool
 * ════════════════════════════════════════════════════════════════════════ */

const path = require('path');
const fs = require('fs');

/* Matched by suffix so the guard holds in the live tree, in an installed copy
 * and in a copy installed under any folder name (§38 pattern). */
const BOT_PATHS = [
  { tail: '/server/data/ad-bots.json', what: 'the ad-bot registry' },
  { tail: '/data/ad-bots.json', what: 'the ad-bot registry' },
  { tail: '/server/data/kimchi-bot', what: 'the Kimchi bot state' },
  { tail: '/data/kimchi-bot', what: 'the Kimchi bot state' },
  { tail: '/server/data/telegram_chat_ids.json', what: 'the Telegram bot chat registry' },
  { tail: '/data/telegram_chat_ids.json', what: 'the Telegram bot chat registry' },
  { tail: '/server/data/telegram-subagents.json', what: 'the BotFather fleet manifest' },
  { tail: '/data/telegram-subagents.json', what: 'the BotFather fleet manifest' },
];

/* Distinctive basenames, so `find … -name ad-bots.json -delete` is caught even
 * though the word the shell splits out is the bare file name. */
const BOT_BASENAMES = {
  'ad-bots.json': 'the ad-bot registry',
  'telegram_chat_ids.json': 'the Telegram bot chat registry',
  'telegram-subagents.json': 'the BotFather fleet manifest',
  'kimchi-bot': 'the Kimchi bot state',
};

const SHELL_TOOLS = new Set(['exec_shell', 'shell_bg', 'run_shell', 'bash', 'sh']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'replace_in_file', 'apply_patch']);
const DELETE_TOOL_RE = /^(delete|remove|unlink|rm|erase)_?(file|dir|directory|path|thing)?$/i;

const DESTRUCTIVE_RE = /\b(rm|unlink|shred|truncate|rmdir)\b/;
const MOVE_RE = /\bmv\b/;
const FIND_DELETE_RE = /\bfind\b[\s\S]*?\s-delete\b/;
const GIT_RM_RE = /\bgit\s+rm\b/;
const DD_RE = /\bdd\b[\s\S]*?\bof=/;
const TOKEN_NAME_RE = /\b[A-Z0-9_]*BOT_TOKEN[A-Z0-9_]*\b/;

function norm(p, cwd) {
  let s = String(p).replace(/\\/g, '/');
  if (!s.startsWith('/')) {
    try { s = path.resolve(cwd || process.cwd(), s).replace(/\\/g, '/'); } catch (_) { /* keep raw */ }
  }
  return s;
}

function botPathOf(p, cwd) {
  if (!p) return null;
  const s = norm(p, cwd);
  const padded = s.startsWith('/') ? s : '/' + s;
  for (const f of BOT_PATHS) {
    if (padded === f.tail || padded.endsWith(f.tail) || padded.includes(f.tail + '/')) return { ...f, path: s };
  }
  return null;
}

/* Every string that identifies a bot: a JSON key, or a *BOT_TOKEN* env name. */
function identities(text) {
  const out = new Set();
  if (!text) return out;
  const s = String(text);
  for (const m of s.matchAll(/"([^"\n]{1,160})"\s*:/g)) out.add('json:' + m[1]);
  for (const m of s.matchAll(/^\s*(?:export\s+)?([A-Z0-9_]*BOT_TOKEN[A-Z0-9_]*)\s*=/gm)) out.add('env:' + m[1]);
  return out;
}

function missingIdentities(before, after) {
  const old = identities(before);
  const now = identities(after);
  const gone = [];
  for (const id of old) if (!now.has(id)) gone.push(id.replace(/^(json|env):/, ''));
  return gone;
}

/* Never echo a token value into a refusal (§9, §23, §31). */
function redact(s) {
  return String(s || '')
    .replace(/(\b[A-Z0-9_]*BOT_TOKEN[A-Z0-9_]*\s*=\s*)\S+/gi, '$1<redacted>')
    .replace(/(=\s*)[A-Za-z0-9:_-]{25,}/g, '$1<redacted>')
    .slice(0, 160);
}

function refuse(what, target, extra) {
  return [
    '🚫 bot-delete-guard: refused — CLAUDE.md §55 (a bot is only ever added, never deleted)',
    '   target: ' + redact(target),
    '   this would delete ' + what + (extra ? ' — ' + extra : ''),
    '   adding a bot is fine; retiring or removing one is the owner\'s decision naming that exact bot (§15).',
  ].join('\n');
}

function looksLikeRemoval(cmd) {
  return (
    DESTRUCTIVE_RE.test(cmd) ||
    MOVE_RE.test(cmd) ||
    FIND_DELETE_RE.test(cmd) ||
    GIT_RM_RE.test(cmd) ||
    DD_RE.test(cmd) ||
    /:?\s*>\s*[^\s>&|]/.test(cmd.replace(/>>/g, ' ')) ||  // single '>' truncates; '>>' appends
    /\bsed\b[^\n]*\s-i[^\n]*\/d\b/.test(cmd) ||  // sed -i '/x/d'
    /\bsed\b[^\n]*\/[^\n]*\/d['"]?(\s|$)/.test(cmd)
  );
}

function guardShell(command, cwd) {
  const cmd = String(command || '');
  if (!cmd) return null;

  // 1) A destructive op naming a bot file or its directory.
  if (looksLikeRemoval(cmd)) {
    const words = cmd.split(/[\s;|&()<>]+/).filter(Boolean);
    for (const w of words) {
      const clean = w.replace(/^['"]|['"]$/g, '');
      const b = botPathOf(clean, cwd);
      if (b) return refuse(b.what, clean);
      const base = clean.split('/').pop();
      if (BOT_BASENAMES[base]) return refuse(BOT_BASENAMES[base], clean);
    }
    // whole-command mention, for paths with spaces or quoting oddities
    for (const f of BOT_PATHS) {
      if (cmd.includes(f.tail) || cmd.includes(f.tail.replace(/^\//, ''))) {
        return refuse(f.what, cmd);
      }
    }
  }

  // 2) Dropping a bot token out of an env file deletes the bot.
  const tokenM = cmd.match(TOKEN_NAME_RE);
  if (tokenM && looksLikeRemoval(cmd)) {
    const b = botPathOf(cmd, cwd) || { what: 'the bot token ' + tokenM[0] + ' (its env assignment)' };
    return refuse(b.what, cmd);
  }

  return null;
}

function readIfExists(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; }
}

function guardWriteFile(bot, target, args, cwd) {
  const before = readIfExists(norm(target, cwd));
  if (before == null) return null; // nothing on disk yet — purely additive
  const after = args.content != null ? args.content : (args.text != null ? args.text : '');
  const gone = missingIdentities(before, after);
  if (gone.length) return refuse(bot.what, target, 'it removes ' + gone.slice(0, 6).join(', ') + (gone.length > 6 ? ' …' : ''));
  return null;
}

function guardEdit(bot, target, args, cwd) {
  const before = readIfExists(norm(target, cwd));
  if (before == null) return null;
  const oldStr = args.old_string != null ? args.old_string : (args.old != null ? args.old : null);
  const newStr = args.new_string != null ? args.new_string : (args.new != null ? args.new : '');
  if (oldStr == null || oldStr === '') return null;
  const after = before.includes(oldStr) ? before.replace(oldStr, newStr) : (before + '\n' + newStr);
  const gone = missingIdentities(before, after);
  if (gone.length) return refuse(bot.what, target, 'it removes ' + gone.slice(0, 6).join(', ') + (gone.length > 6 ? ' …' : ''));
  return null;
}

function guardPatch(bot, target, args) {
  const patch = String(args.patch || args.diff || '');
  if (!patch) return null;
  const removed = [];
  for (const line of patch.split('\n')) {
    if (!line.startsWith('-') || line.startsWith('---')) continue;
    for (const id of identities(line)) removed.push(id.replace(/^(json|env):/, ''));
  }
  if (!removed.length) return null;
  const addedText = patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
  const gone = removed.filter((id) => !identities(addedText).has('json:' + id) && !identities(addedText).has('env:' + id));
  if (gone.length) return refuse(bot.what, target, 'the patch removes ' + gone.slice(0, 6).join(', '));
  return null;
}

/**
 * Returns a refusal string when the tool call would delete bot material,
 * otherwise null. Never throws for normal input, never writes anything.
 */
function guardBotDelete(name, args, cwd) {
  try {
    if (!name) return null;
    args = args || {};
    const n = String(name).toLowerCase();

    if (SHELL_TOOLS.has(n)) return guardShell(args.command, cwd);

    const target = args.file || args.path || args.filename || args.target;

    if (DELETE_TOOL_RE.test(n)) {
      const candidates = [target, args.dir, args.directory, args.destination].filter(Boolean);
      for (const p of candidates) {
        const bot = botPathOf(p, cwd);
        if (bot) return refuse(bot.what, p);
      }
      return null;
    }

    if (!WRITE_TOOLS.has(n)) return null;
    const bot = botPathOf(target, cwd);
    if (!bot) return null;

    if (n === 'write_file') return guardWriteFile(bot, target, args, cwd);
    if (n === 'apply_patch') return guardPatch(bot, target, args);
    return guardEdit(bot, target, args, cwd);
  } catch (_) {
    // A guard that cannot load or run must not take the tool loop down; the
    // rule still binds the agent, and the probe pins the normal paths.
    return null;
  }
}

module.exports = { guardBotDelete, botPathOf, identities, missingIdentities, BOT_PATHS };
