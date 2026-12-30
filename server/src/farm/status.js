'use strict';
/**
 * hakster farm — read-only status snapshot.
 *
 * Backs `GET /api/admin/farm/status` (owner-gated). This module is deliberately
 * READ ONLY: it stats files, reads /proc, and issues a bounded loopback HTTP
 * GET to each instance's /healthz. It never writes, never signals, never
 * spawns farm.sh, and never reclaims a port marker — those are farm.sh's job,
 * and an agent or a dashboard refresh must not be able to stop an instance.
 *
 * The rules below mirror farm.sh exactly so the panel and the CLI cannot
 * disagree about whether an instance is up:
 *   root     $HAKSTER_FARM_ROOT  else ~/hakster-farm, else /srv/hakster-farm
 *   app      $HAKSTER_FARM_APP   else <this dir>/app.js
 *   running  pid file holds digits AND /proc/<pid>/cmdline contains APP
 *            AND kill(pid, 0) succeeds           (is_ours + is_running)
 *   health   GET http://127.0.0.1:<port>/healthz -> 2xx   (health_ok)
 *   idle     now - run/<name>.seen (epoch seconds)   (cmd_reap)
 *
 * A pid that fails the ownership check is reported "stale" and left alone —
 * the farm's core safety contract is that a recycled pid is never touched.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_ROOT = '/home/ghost/hakster-farm';
const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/; // require_name() parity
const HEALTH_TIMEOUT_MS = 1500;
const PS_TIMEOUT_MS = 1500;

function rootDir() {
  // Prefer the env the farm actually runs under; fall back to the userspace
  // default this repo initialised, then to the root-owned layout from the spec.
  const env = String(process.env.HAKSTER_FARM_ROOT || '').trim();
  if (env) return env;
  if (fs.existsSync(DEFAULT_ROOT)) return DEFAULT_ROOT;
  if (fs.existsSync('/srv/hakster-farm')) return '/srv/hakster-farm';
  return DEFAULT_ROOT;
}

function appPath() {
  const env = String(process.env.HAKSTER_FARM_APP || '').trim();
  return env || path.join(__dirname, 'app.js');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
}

function digits(file) {
  const raw = readText(file).trim();
  const n = Number.parseInt(raw.replace(/[^0-9]/g, ''), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

/** True only for a pid this farm started (is_ours + is_running in farm.sh). */
function isRunning(pid, app) {
  if (!pid) return false;
  let cmdline;
  try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); }
  catch (_) { return false; }
  if (!cmdline.includes(app)) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

/** Elapsed seconds for a live pid, or null. Bounded, no shell. */
function pidUptimeSec(pid) {
  if (!pid) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'etimes=', '-p', String(pid)], { timeout: PS_TIMEOUT_MS }, (err, stdout) => {
      if (err) return resolve(null);
      const n = Number.parseInt(String(stdout).trim(), 10);
      resolve(Number.isInteger(n) && n >= 0 ? n : null);
    });
  });
}

/** GET /healthz on the loopback — the only proof of life farm.sh trusts. */
async function healthCheck(port) {
  if (!port) return { ok: false, ms: 0, detail: 'no-port' };
  const started = Date.now();
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return { ok: r.ok, status: r.status, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, detail: err && err.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

function logBytes(file) {
  try { return fs.statSync(file).size; } catch (_) { return 0; }
}

/** Port reservation markers — reported, never reclaimed here. */
function portMarkers(instancesDir) {
  const reserved = [];
  const orphaned = [];
  let names = [];
  try { names = fs.readdirSync(instancesDir); } catch (_) { return { reserved, orphaned }; }
  for (const entry of names) {
    const m = /^port\.(\d+)$/.exec(entry);
    if (!m) continue;
    const port = Number.parseInt(m[1], 10);
    if (!Number.isInteger(port) || port <= 0) continue;
    const owner = readText(path.join(instancesDir, entry)).trim().split('\n')[0].replace(/[^A-Za-z0-9_-]/g, '');
    const owned = Boolean(owner) && fs.existsSync(path.join(instancesDir, owner));
    const row = { port, owner: owner || null };
    if (owned) reserved.push(row); else orphaned.push(row);
  }
  reserved.sort((a, b) => a.port - b.port);
  orphaned.sort((a, b) => a.port - b.port);
  return { reserved, orphaned };
}

async function instanceRow(instancesDir, name, app, now) {
  const dir = path.join(instancesDir, name);
  const meta = readJson(path.join(dir, 'meta.json'));
  const portFile = digits(path.join(dir, 'port')) || (meta && Number.parseInt(meta.port, 10)) || null;
  const pid = digits(path.join(dir, 'pid'));
  const running = isRunning(pid, app);
  const logFile = (meta && meta.log) || path.join(rootDir(), 'logs', `${name}.log`);

  const seenRaw = digits(path.join(rootDir(), 'run', `${name}.seen`));
  const idleSec = seenRaw ? Math.max(0, now - seenRaw) : null;

  let status;
  let health = null;
  let uptimeSec = null;

  if (running) {
    health = await healthCheck(portFile);
    uptimeSec = await pidUptimeSec(pid);
    status = health.ok ? 'ok' : 'unhealthy';
  } else if (pid) {
    // A pid file we cannot vouch for: recycled pid, foreign process, or a
    // corpse. farm.sh prune blanks the file; nothing is touched here.
    status = 'stale';
  } else {
    status = 'stopped';
  }

  return {
    name,
    port: portFile,
    pid,
    running,
    status,
    health,
    uptimeSec,
    idleSec,
    lastSeenAt: seenRaw ? new Date(seenRaw * 1000).toISOString() : null,
    createdAt: (meta && meta.created) || null,
    logFile,
    logBytes: logBytes(logFile),
    metaPresent: Boolean(meta),
  };
}

/**
 * Full read-only snapshot. Never throws on a missing farm root — an
 * uninitialised farm is reported as initialised:false with zero instances.
 */
async function snapshot() {
  const root = rootDir();
  const app = appPath();
  const instancesDir = path.join(root, 'instances');
  const now = Math.floor(Date.now() / 1000);

  const out = {
    checkedAt: new Date().toISOString(),
    readOnly: true,
    root,
    app,
    appPresent: fs.existsSync(app),
    initialised: fs.existsSync(instancesDir),
    // The spec expects the root-owned layout; a userspace root is a valid but
    // non-final placement, and the panel should say which one it is looking at.
    layout: /^\/(srv|opt)\//.test(root) ? 'root-owned' : 'userspace',
    instanceCount: 0,
    counts: { ok: 0, unhealthy: 0, stopped: 0, stale: 0 },
    instances: [],
    ports: { reserved: [], orphaned: [] },
    notes: [],
  };

  if (!out.initialised) {
    out.notes.push(`no instances directory at ${instancesDir} (run: farm.sh init)`);
    return out;
  }

  let names = [];
  try {
    names = fs.readdirSync(instancesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && NAME_RE.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch (err) {
    out.notes.push(`cannot read ${instancesDir}: ${err.code || err.message}`);
    return out;
  }

  const rows = await Promise.all(names.map((n) => instanceRow(instancesDir, n, app, now)));

  for (const row of rows) {
    out.counts[row.status] = (out.counts[row.status] || 0) + 1;
    if (!row.metaPresent) out.notes.push(`${row.name}: no meta.json (incomplete instance record)`);
    if (row.status === 'stale') out.notes.push(`${row.name}: pid ${row.pid} is not this farm's app — left untouched (farm.sh prune clears it)`);
    if (row.status === 'unhealthy') out.notes.push(`${row.name}: port ${row.port} not answering /healthz`);
  }

  out.instances = rows;
  out.instanceCount = rows.length;
  out.ports = portMarkers(instancesDir);
  if (out.ports.orphaned.length) {
    out.notes.push(`${out.ports.orphaned.length} orphaned port marker(s) — farm.sh prune reclaims them`);
  }
  if (!out.appPresent) out.notes.push(`instance app not found at ${app}`);

  return out;
}

module.exports = { snapshot, isRunning, rootDir, appPath };
