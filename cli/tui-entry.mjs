/* Bun entry point for the OpenTUI TUI.
 *
 * cli/index.js spawns `bun tui-entry.mjs` when `hakster tui` is invoked under
 * Node, because @opentui/core loads a native Zig binary via Bun's FFI. When
 * the CLI is already running under Bun, index.js imports ui-fb.mjs directly
 * instead.
 *
 * Sign-in (owner, 2026-11-23): launched directly, this entry used to skip the
 * config load index.js does, so /api/agent/run ran anonymously and the server
 * answered with its 5 safe tools instead of the owner's full set. The key is
 * read here in-process from the same config.json `hakster init` writes, so a
 * direct launch is signed in exactly like `hakster tui`. The value is never
 * printed, logged or put in argv (§23).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import homeDirPkg from './src/home-dir.js';
import { fileURLToPath } from 'node:url';

// Windows sets USERPROFILE, not HOME. The bundle and the modules it imports
// read process.env.HOME, and this entry is a separate process from index.js —
// pin the same home root here before anything else loads (owner, 2026-11-26:
// "windows flow … we need to ace this").
if (!process.env.HOME || process.env.HAKSTER_HOME) process.env.HOME = homeDirPkg.homeDir();

if (!process.env.HAKSTER_API_KEY || !process.env.HAKSTER_API_URL) {
  try {
    const cfgPath = path.join(homeDirPkg.haksterDir(), 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!process.env.HAKSTER_API_KEY && cfg && typeof cfg.apiKey === 'string' && cfg.apiKey) {
      process.env.HAKSTER_API_KEY = cfg.apiKey;
    }
    // The server this install was pointed at. Same reason as index.js: the
    // bundle's fallback is loopback, which is only right on the box running the
    // server. Read here so a direct `bun tui-entry.mjs` launch resolves the
    // same target as `hakster tui` (Surface Pro, 2026-11-26 — "fetch failed").
    const server = String((cfg && cfg.server) || process.env.HAKSTER_SERVER || '').replace(/\/+$/, '');
    if (server && !process.env.HAKSTER_API_URL) process.env.HAKSTER_API_URL = server;
    if (server && !process.env.HAKSTER_URL) {
      const ws = server.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws'));
      process.env.HAKSTER_URL = `${ws}/ws`;
    }
  } catch {
    /* no config: run as before, unsigned — the caller sees the reduced tool set */
  }
}

// The vault's keys (~/.secrets.env) are env the TUI's own lanes read. Loaded
// before the bundle is imported, so a key saved in an earlier session is
// available from the first turn without relying on the operator's shell. A
// value is never printed — the loader answers counts and names only (§9, §23).
try {
  const secretsMod = await import('./src/secret-env.js');
  const loader = secretsMod && typeof secretsMod.loadSecretsIntoEnv === 'function'
    ? secretsMod
    : secretsMod && secretsMod.default;
  if (loader && typeof loader.loadSecretsIntoEnv === 'function') loader.loadSecretsIntoEnv();
} catch { /* no secrets file, or an unreadable one — run as before */ }

// Update on launch: if an earlier session downloaded and verified a newer CLI,
// swap it in before the bundle is imported, so this session runs the new code
// (the Claude Code model: update in-session, apply on restart). The import is
// dynamic for exactly that reason — a static import would load the old bundle
// before this runs. A failed apply must never stop the TUI.
// The updater is also bundled into ui-fb.mjs, where __dirname is the bundle's
// directory; this entry knows the real CLI directory, so it tells the updater.
process.env.HAKSTER_CLI_DIR = process.env.HAKSTER_CLI_DIR || path.dirname(fileURLToPath(import.meta.url));
try {
  const mod = await import('./src/updater.js');
  const updater = mod && typeof mod.applyPending === 'function' ? mod : mod && mod.default;
  if (updater) {
    // A staged package is applied here before the bundle is imported, without
    // asking (owner, 2026-11-26: "need ours auto like claude does"). The old
    // [i/w] choice is still reachable with HAKSTER_UPDATE_PROMPT=ask.
    let go = true;
    if (typeof updater.promptStagedUpdate === 'function') {
      const choice = await updater.promptStagedUpdate();
      if (choice && choice.action === 'wait') {
        go = false;
        process.stderr.write(`⬆ CLI v${choice.pending.version} is staged — will ask again on the next start.\n`);
      }
    }
    const applied = go && typeof updater.applyPending === 'function' ? updater.applyPending() : null;
    if (applied && applied.applied) {
      process.stderr.write(`✓ CLI updated to v${applied.version} (was v${applied.from})\n`);
    } else if (applied && applied.superseded) {
      /* The record names a build this install has already passed: there is no
       * update here, so there is nothing to report (§10 — never announce a
       * downgrade, never call a non-update a failed one). */
    } else if (applied && applied.reason && applied.reason !== 'current' && applied.reason !== 'already applied') {
      process.stderr.write(`⬆ update not applied: ${applied.reason}\n`);
    }
  }
} catch {
  /* updater unavailable or stage unusable — open the TUI as it is */
}

// Report the version this copy actually carries — the same package.json the
// installer ships and /cli/latest.json publishes, so the splash, header and
// widget cannot drift apart.
function readVersion() {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

const { start } = await import('./ui-fb.mjs');
// Awaited, and failing loudly. This call used to be fire-and-forget: when the
// renderer could not open, Bun printed an unhandled-rejection trace — or
// nothing at all — and the launcher saw only a non-zero exit ("dashboard TUI
// exited", Surface Pro, 2026-11-26). One clear line here is what the launcher
// captures, prints back and writes to its crash log, so a failure is always
// reported by its cause (§10, §13, §50.1). Never exits on success: the renderer
// owns the event loop from here.
try {
  await start({ version: process.env.HAKSTER_TUI_VERSION || readVersion() });
} catch (err) {
  const msg = String((err && (err.stack || err.message)) || err);
  process.stderr.write(`✗ dashboard failed to start: ${msg}\n`);
  process.exitCode = 1;
}
