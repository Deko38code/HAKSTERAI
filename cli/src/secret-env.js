'use strict';
/* secret-env.js — load `~/.secrets.env` into the CLI's own process environment.
 *
 * Owner, 2026-12-16: "my password and secrets env keys get stored to box in our
 * cli … let me enter passwords for agents hakster etc". Storing a key was only
 * half of it: the TUI wrote `~/.secrets.env` (mode 600) and then nothing in the
 * CLI ever read the file, so a key the operator pasted in the vault never
 * reached a provider lane that looks for it in `process.env`. This module is
 * that missing read.
 *
 * Rules, and they are the reason this is one small module:
 *
 *   - Values never leave this file. `loadSecretsIntoEnv()` returns counts and
 *     names only — never a value — so a caller cannot log or print one by
 *     accident (§9, §23, §31).
 *   - An explicit environment wins. A name already set (a real shell export, a
 *     service manager's env, a CI variable) is NOT overwritten by default; the
 *     file is the fallback, not the authority. `overwrite: true` exists for the
 *     vault's own save path, which is the operator saying so directly.
 *   - The format is the shell script's, not a second one: `NAME=value`,
 *     `export NAME=value`, `#` comments, and a quoted value keeps its inner
 *     characters exactly. Nothing is executed, nothing is expanded.
 *   - A missing or unreadable file is not an error. It is simply no secrets.
 */

const fs = require('fs');
const path = require('path');
const { homeDir } = require('./home-dir');

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LINE_RE = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** The file `~/bin/secret-add` writes: `$SECRETS_FILE`, else `<home>/.secrets.env`. */
function secretsFile(env = process.env) {
  const override = String((env && env.SECRETS_FILE) || '').trim();
  if (override) return override;
  return path.join(homeDir(env), '.secrets.env');
}

/**
 * Parse an env file's text into `[name, value]` pairs.
 *
 * Deliberately dumb: no expansion, no command substitution, no `set -a`
 * semantics beyond the assignment itself. A value is taken literally, which is
 * what a pasted API key needs. A quoted value keeps everything inside the
 * quotes; an unquoted one drops a trailing ` # comment`.
 */
function parseSecretsText(text) {
  const pairs = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const name = m[1];
    if (!NAME_RE.test(name)) continue;
    let value = m[2];
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value[value.length - 1] === q) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/[ \t]#/);
      if (hash >= 0) value = value.slice(0, hash);
    }
    if (!value) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

/**
 * Read the secrets file and set every name into `env` that is not already set.
 *
 * Returns `{ file, ok, found, loaded, kept, names, mode }` — never a value.
 * `ok:false` means the file could not be read (missing is the normal case on a
 * fresh install), which the caller reports as "no secrets yet", not a fault.
 */
function loadSecretsIntoEnv(opts = {}) {
  const env = opts.env || process.env;
  const file = opts.file || secretsFile(env);
  let text;
  let mode = null;
  try {
    text = fs.readFileSync(file, 'utf8');
    mode = (fs.statSync(file).mode & 0o777).toString(8);
  } catch {
    return { file, ok: false, found: 0, loaded: 0, kept: 0, names: [], mode: null };
  }
  const pairs = parseSecretsText(text);
  const names = [];
  let loaded = 0;
  let kept = 0;
  for (const [name, value] of pairs) {
    names.push(name);
    const present = env[name] != null && env[name] !== '';
    if (present && opts.overwrite !== true) { kept++; continue; }
    env[name] = value;
    loaded++;
  }
  return { file, ok: true, found: pairs.length, loaded, kept, names, mode };
}

/**
 * Put one value the operator just typed into this process's environment.
 *
 * This is the live half of the vault: the file is the durable copy, and this
 * makes the key usable by a lane in the running session without a restart. The
 * return value is the fact, never the value.
 */
function applySecretToEnv(name, value, env = process.env) {
  const n = String(name == null ? '' : name).trim();
  if (!NAME_RE.test(n)) return { ok: false, reason: 'invalid-name' };
  const v = String(value == null ? '' : value).replace(/[\r\n]+$/, '');
  if (!v) return { ok: false, reason: 'empty' };
  const replaced = env[n] != null && env[n] !== '';
  env[n] = v;
  return { ok: true, replaced };
}

module.exports = {
  NAME_RE,
  secretsFile,
  parseSecretsText,
  loadSecretsIntoEnv,
  applySecretToEnv,
};
