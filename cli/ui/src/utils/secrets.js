import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { homeDir } from '../../../src/home-dir.js';

/* Entering an API key from inside the CLI — the TUI counterpart of
 * `~/bin/secret-add`.
 *
 * Owner, 2026-12-04: "just build in our cli a prompt to show for our keys
 * secrets etc". The reason it is needed: `secret-add` prompts with hidden input
 * through the terminal, so it only works in a real TTY. Run it from a dashboard
 * shell (or any piped shell) and it refuses with "no terminal on stdin", which
 * is exactly where the owner was trying to paste a key. The CLI already has a
 * masked-input window for the approval password, so the same window now takes a
 * key and writes it to the same file, in the same format, mode 600.
 *
 * The file is `~/.secrets.env` (SECRETS_FILE overrides it, exactly as the shell
 * script honours), and the conventions are the shell script's, not a second set:
 *
 *   - the name must be `[A-Za-z_][A-Za-z0-9_]*`;
 *   - an existing name is NOT overwritten unless `replace` is passed — the
 *     script refuses, and a silent overwrite of a working key is worse than a
 *     refusal;
 *   - the file's own style is preserved (`export NAME=value` stays `export`);
 *   - the write is atomic: a 600 temp file in the same directory, then rename,
 *     so a crash mid-write cannot leave a half-written env file and no plaintext
 *     temp copy survives;
 *   - the value never leaves this module. Results carry its length and a masked
 *     prefix only, never the value (§9, §23).
 */

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LINE_RE = /^[ \t]*(export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=/;

/** The env file the shell script writes: `$SECRETS_FILE` or `<home>/.secrets.env`. */
export function secretsFilePath(env = process.env) {
  const override = String((env && env.SECRETS_FILE) || '').trim();
  if (override) return override;
  return path.join(homeDir(env), '.secrets.env');
}

function readFileText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** `export` when the file already uses it, `bare` otherwise. */
export function secretsStyle(text) {
  return /^[ \t]*export[ \t]+[A-Za-z_]/m.test(String(text || '')) ? 'export' : 'bare';
}

/** Every name in the file, in file order. Values are never returned (§9). */
export function listSecretNames(file = secretsFilePath()) {
  const text = readFileText(file);
  if (!text) return [];
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LINE_RE.exec(line);
    if (m) names.push(m[2]);
  }
  return names;
}

/** True when the name is already present, `export`-prefixed or not. */
export function hasSecret(name, file = secretsFilePath()) {
  const want = String(name || '');
  if (!NAME_RE.test(want)) return false;
  return listSecretNames(file).includes(want);
}

/** A masked confirmation — the prefix and the length, never the value. */
export function maskSecret(value) {
  const v = String(value == null ? '' : value);
  let prefix = '';
  if (/^sk_live_/.test(v)) prefix = 'sk_live_';
  else if (/^sk_test_/.test(v)) prefix = 'sk_test_';
  else if (/^pk_live_/.test(v)) prefix = 'pk_live_';
  else if (/^pk_test_/.test(v)) prefix = 'pk_test_';
  else if (/^rk_live_/.test(v)) prefix = 'rk_live_';
  else if (/^whsec_/.test(v)) prefix = 'whsec_';
  else if (/^(ghp_|gho_|ghs_)/.test(v)) prefix = 'github_';
  const chars = `${v.length} chars`;
  return prefix ? `${prefix}… (${chars})` : `(…${chars})`;
}

/**
 * Write one secret into the env file.
 *
 * Returns `{ ok, file, length, mask, created, replaced, style }` — never the
 * value. `reason` is a short machine word (`invalid-name`, `empty`,
 * `exists`, `write-failed`) that the caller turns into one notice line.
 */
export function setSecret(name, value, opts = {}) {
  const file = opts.file || secretsFilePath();
  const replace = opts.replace === true;
  const cleanName = String(name == null ? '' : name).trim();
  // A trailing newline/CR is what a paste carries; inner characters are kept
  // exactly, as the shell script does.
  const cleanValue = String(value == null ? '' : value).replace(/[\r\n]+$/, '');

  if (!NAME_RE.test(cleanName)) return { ok: false, reason: 'invalid-name' };
  if (!cleanValue) return { ok: false, reason: 'empty' };

  const existing = readFileText(file);
  // Refuse an existing name unless the caller explicitly said replace — the
  // same refusal `secret-add` gives. Silently overwriting a working key is
  // exactly the mistake that takes a service down.
  const exists = existing != null && listSecretNames(file).includes(cleanName);
  if (exists && !replace) return { ok: false, reason: 'exists' };

  const style = secretsStyle(existing);
  const prefix = style === 'export' ? 'export ' : '';
  const lines = existing == null ? [] : existing.split(/\r?\n/);
  // A trailing empty string from the final newline is dropped and re-added, so
  // the file keeps exactly one final newline whether or not it had one.
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const assignment = `${prefix}${cleanName}=${cleanValue}`;
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const m = LINE_RE.exec(lines[i]);
    if (m && m[2] === cleanName) {
      lines[i] = assignment;
      replaced = true;
      break;
    }
  }
  if (!replaced) lines.push(assignment);

  const text = `${lines.join('\n')}\n`;
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.secret-add.${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // `wx` refuses to reuse an existing path, so the write cannot follow a
    // planted symlink into another file.
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    return { ok: false, reason: 'write-failed', detail: (e && e.message) || 'write failed' };
  }

  return {
    ok: true,
    file,
    length: cleanValue.length,
    mask: maskSecret(cleanValue),
    created: existing == null,
    replaced,
    style,
  };
}

/* The names the vault offers to fill, in the order they are usually set.
 *
 * These are the env names the CLI's own lanes and ours tools actually read
 * (`grep process.env.*_KEY cli/ server/src/providers.js`), not a wish list: a
 * name offered here that nothing reads would be a key saved where nothing can
 * use it — the exact mistake this intake exists to avoid. `purpose` is what the
 * lane is for, shown to the operator so the right key goes in the right slot.
 * A name already in the file that is not in this list still appears (listed
 * after these), so nothing the operator saved earlier becomes invisible.
 */
export const KNOWN_SECRET_SLOTS = [
  { name: 'ANTHROPIC_API_KEY', purpose: 'claude / anthropic lanes' },
  { name: 'OPENAI_API_KEY', purpose: 'openai lanes' },
  { name: 'CODEX_API_KEY', purpose: 'codex lanes' },
  { name: 'OPENROUTER_API_KEY', purpose: 'openrouter lanes' },
  { name: 'NOUS_API_KEY', purpose: 'nous lanes' },
  { name: 'GEMINI_API_KEY', purpose: 'gemini lanes' },
  { name: 'FIRECRAWL_API_KEY', purpose: 'firecrawl scrape' },
  { name: 'HERMES_API_KEY', purpose: 'hermes' },
  { name: 'NVIDIA_NIM_API_KEY', purpose: 'nvidia nim' },
  { name: 'MISTRAL_API_KEY', purpose: 'mistral' },
  { name: 'CODEBUFF_API_KEY', purpose: 'codebuff' },
  { name: 'CLOUDFLARE_API_TOKEN', purpose: 'cloudflare api' },
  { name: 'OLLAMA_CLOUD_KEY_2', purpose: 'ollama cloud key 2' },
];

/**
 * The vault's slot list: every offered name with its real set/unset state, then
 * any name already in the file that is not in the offered list. Never a value —
 * a name, what it is for, and whether it is present (§9, §23).
 */
export function secretSlots(file = secretsFilePath()) {
  const present = new Set(listSecretNames(file));
  const known = KNOWN_SECRET_SLOTS.map((slot) => ({
    name: slot.name,
    label: slot.name,
    purpose: slot.purpose,
    set: present.has(slot.name),
  }));
  const knownNames = new Set(KNOWN_SECRET_SLOTS.map((slot) => slot.name));
  const extras = [...present]
    .filter((n) => !knownNames.has(n))
    .map((n) => ({ name: n, label: n, purpose: 'in the file', set: true }));
  return [...known, ...extras];
}

/** What the prompt may show: where the file is and which names it holds. */
export function secretsState(file = secretsFilePath()) {
  const names = listSecretNames(file);
  let mode = null;
  try { mode = (fs.statSync(file).mode & 0o777).toString(8); } catch { /* no file yet */ }
  return { file, names, count: names.length, mode };
}
