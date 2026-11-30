'use strict';
/**
 * hakterm-pool.js — one isolated HakTerm instance per user.
 *
 * Owner, 2026-11-29: "we need each cli on separate instances ... make sure we
 * can handle multiple users."
 *
 * Before this module every browser session talked to the single shared
 * hakterm.mjs on 127.0.0.1:8100. That process has one global cwd, one memory
 * bank, one session store and one `/cd`, so two users overwrote each other.
 *
 * This pool gives every signed-in account its own OS process:
 *
 *   /home/ghost/hakterm-users/<userKey>/workspace   <- process cwd
 *   /home/ghost/hakterm-users/<userKey>/.hakterm   <- sessions, memory, brain
 *   /home/ghost/hakterm-users/<userKey>/instance.log
 *
 * Instances are detached, reuse a stable hash-derived port across server
 * restarts (when still healthy), are capped by HAKTERM_POOL_MAX, and are
 * reaped after HAKTERM_POOL_IDLE_MS of no traffic. A parent-pid watchdog in
 * hakterm.mjs means an instance never outlives the server that spawned it.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');

const ROOT = process.env.HAKTERM_USERS_ROOT || '/home/ghost/hakterm-users';
const SCRIPT = process.env.HAKTERM_SCRIPT || '/home/ghost/dsterm/hakterm.mjs';
const BASE_PORT = Number(process.env.HAKTERM_POOL_BASE_PORT || 8110);
const PORT_SPAN = Number(process.env.HAKTERM_POOL_PORT_SPAN || 400);
// Pool knobs can also come from <ROOT>/pool-config.json so capacity can be
// raised without touching the PM2 environment. Env still wins.
const POOL_CONFIG = (() => {
  const file = process.env.HAKTERM_POOL_CONFIG || path.join(ROOT, 'pool-config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
})();
const MAX_INSTANCES = Math.max(1, Number(process.env.HAKTERM_POOL_MAX || POOL_CONFIG.max || 5));
const IDLE_MS = Math.max(60000, Number(process.env.HAKTERM_POOL_IDLE_MS
  || (POOL_CONFIG.idleMinutes ? POOL_CONFIG.idleMinutes * 60 * 1000 : 45 * 60 * 1000)));
const BOOT_TIMEOUT_MS = Number(process.env.HAKTERM_POOL_BOOT_TIMEOUT_MS || 30000);
const FALLBACK_PORT = Number(process.env.HAKTERM_FALLBACK_PORT || 8100);
const ENABLED = process.env.HAKTERM_POOL_DISABLED !== '1';
const REGISTRY = path.join(ROOT, 'registry.json');

/** key -> { key, port, child, pid, startedAt, lastUsed, workspace, stateDir } */
const instances = new Map();
const pending = new Map();

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function keyFor(user) {
  if (!user) return null;
  const raw = String(user.id || user.email || user.username || '').trim();
  if (!raw) return null;
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || null;
}

function hash32(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf8')) || {}; } catch { return {}; }
}

function saveRegistry() {
  const out = {};
  for (const [key, rec] of instances) {
    out[key] = {
      port: rec.port,
      pid: (rec.child && rec.child.pid) || rec.pid || 0,
      startedAt: rec.startedAt,
      lastUsed: rec.lastUsed,
      workspace: rec.workspace,
    };
  }
  try {
    fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    const temporary = REGISTRY + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(out, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, REGISTRY);
  } catch (error) {
    console.error('[hakterm-pool] registry write failed:', error.message);
  }
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (inUse) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function health(port, timeoutMs = 1200) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

async function allocatePort(key) {
  const reserved = new Set([...instances.values()].map((rec) => rec.port));
  const start = hash32(key) % PORT_SPAN;
  for (let offset = 0; offset < PORT_SPAN; offset += 1) {
    const port = BASE_PORT + ((start + offset) % PORT_SPAN);
    if (reserved.has(port) || port === FALLBACK_PORT) continue;
    if (await portInUse(port)) continue;
    return port;
  }
  throw new Error('no free HakTerm port in pool range');
}

function stopInstance(rec, reason) {
  if (!rec) return;
  try {
    if (rec.child && rec.child.pid) process.kill(-rec.child.pid, 'SIGTERM');
    else if (rec.pid) process.kill(rec.pid, 'SIGTERM');
  } catch {
    try { if (rec.pid) process.kill(rec.pid, 'SIGTERM'); } catch {}
  }
  instances.delete(rec.key);
  saveRegistry();
  console.log(`[hakterm-pool] stopped ${rec.key} (:${rec.port}) — ${reason}`);
}

async function evictForCapacity() {
  if (instances.size < MAX_INSTANCES) return;
  let victim = null;
  for (const rec of instances.values()) {
    if (!victim || rec.lastUsed < victim.lastUsed) victim = rec;
  }
  if (victim) stopInstance(victim, 'capacity eviction');
  // give the port a moment to release before the replacement binds it
  await sleep(400);
}

async function spawnInstance(key, user) {
  const directory = path.join(ROOT, key);
  const workspace = path.join(directory, 'workspace');
  const stateDir = path.join(directory, '.hakterm');
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const port = await allocatePort(key);
  let logFd = 'ignore';
  try { logFd = fs.openSync(path.join(directory, 'instance.log'), 'a', 0o600); } catch {}

  const child = spawn(process.execPath, [SCRIPT, '--web'], {
    cwd: workspace,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      HAKTERM_WEB: '1',
      HAKTERM_PORT: String(port),
      // The Codex tool bridge reads HAKTERM_MCP_URL first; without this it
      // would inherit the shared 8100 instance from the server env and run the
      // user's tools in somebody else's workspace.
      HAKTERM_MCP_URL: `http://127.0.0.1:${port}`,
      HAKTERM_STATE_DIR: stateDir,
      HAKTERM_WORKSPACE: workspace,
      HAKTERM_INSTANCE_USER: key,
      HAKTERM_PARENT_PID: String(process.pid),
    },
  });
  child.unref();

  const rec = { key, port, child, pid: child.pid, startedAt: Date.now(), lastUsed: Date.now(), workspace, stateDir };
  instances.set(key, rec);
  saveRegistry();
  console.log(`[hakterm-pool] started ${key} on :${port} (pid ${child.pid})`);

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = await health(port, 1000);
    if (state && state.instance === key) return rec;
    if (child.exitCode !== null) break;
    await sleep(300);
  }

  stopInstance(rec, 'boot timeout');
  const error = new Error('HakTerm instance failed to start');
  error.code = 'POOL_BOOT_FAILED';
  throw error;
}

async function ensure(user) {
  const key = keyFor(user);
  // Static art and unauthenticated shell requests use the legacy shared
  // instance; no user data is reachable without requireHaktermAccess.
  if (!key) return { key: 'shared', port: FALLBACK_PORT, shared: true, lastUsed: Date.now() };
  if (!ENABLED) return { key: 'shared', port: FALLBACK_PORT, shared: true, lastUsed: Date.now() };
  if (pending.has(key)) return pending.get(key);

  const task = (async () => {
    const live = instances.get(key);
    if (live) {
      const state = await health(live.port);
      if (state && state.instance === key) {
        live.lastUsed = Date.now();
        return live;
      }
      instances.delete(key);
    }

    // Reuse an instance that survived a server restart, if it is still ours.
    const registry = loadRegistry()[key];
    if (registry && registry.port) {
      const state = await health(registry.port);
      if (state && state.instance === key) {
        const rec = {
          key,
          port: registry.port,
          pid: registry.pid || state.pid || 0,
          child: null,
          startedAt: registry.startedAt || Date.now(),
          lastUsed: Date.now(),
          workspace: registry.workspace || path.join(ROOT, key, 'workspace'),
          stateDir: path.join(ROOT, key, '.hakterm'),
        };
        instances.set(key, rec);
        saveRegistry();
        return rec;
      }
    }

    await evictForCapacity();
    return spawnInstance(key, user);
  })();

  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}

function touch(userOrKey) {
  const key = typeof userOrKey === 'string' ? userOrKey : keyFor(userOrKey);
  const rec = key && instances.get(key);
  if (rec) rec.lastUsed = Date.now();
}

function reap() {
  const now = Date.now();
  for (const rec of [...instances.values()]) {
    if (now - rec.lastUsed < IDLE_MS) continue;
    stopInstance(rec, 'idle timeout');
  }
}

function status() {
  const now = Date.now();
  return [...instances.values()]
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .map((rec) => ({
      user: rec.key,
      port: rec.port,
      pid: (rec.child && rec.child.pid) || rec.pid || 0,
      uptimeSeconds: Math.round((now - rec.startedAt) / 1000),
      idleSeconds: Math.round((now - rec.lastUsed) / 1000),
      workspace: rec.workspace,
    }));
}

function killAll(reason) {
  for (const rec of [...instances.values()]) stopInstance(rec, reason);
}

const reaper = setInterval(reap, 60000);
if (typeof reaper.unref === 'function') reaper.unref();
process.on('exit', () => killAll('server exit'));

module.exports = { ensure, touch, status, reap, killAll, MAX_INSTANCES, IDLE_MS, ROOT, ENABLED };
