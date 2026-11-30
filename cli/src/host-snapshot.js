/* host-snapshot.js — the box this CLI is installed on, measured here.
 *
 * Owner, 2026-12-01: "when users ask hakster to check cpu shouldnt say its our
 * dell when its really not it a different machine hakster should pick up if cli
 * is installed on any box".
 *
 * The agent runs server-side, so every machine block it receives described the
 * server's host — on Lenovo, Mint, Windows or the Surface it read as the Dell.
 * The CLI therefore measures ITS OWN box (os + /proc/stat + /proc/meminfo) and
 * sends it as `clientMachine` with each /api/agent/run, so the model can tell
 * the two apart and attribute CPU/RAM to the right host.
 *
 * Rules:
 *  - §10/§13/§50.1: every number is measured. A reading that is not real on
 *    this platform (Windows loadavg is [0,0,0]) is null, never a fake 0.
 *  - §22/§19.3/§26: nothing here touches a model, route, provider, rate or plan.
 *  - Nothing secret is included — hostname and hardware only, never a key.
 */

const os = require('os');
const fs = require('fs');

const GB = 1073741824;

// ── CPU sampling ────────────────────────────────────────────────────────────
// cpu% needs two readings, so the module samples once at load and again on each
// call: the first request of a session reports cpu_pct null (it has no delta
// yet) rather than inventing one.
let _prevCpu = null;

function _readProcStat() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
    if (!line || !line.startsWith('cpu')) return null;
    const f = line.trim().split(/\s+/).slice(1).map(Number);
    if (f.length < 4 || f.some(Number.isNaN)) return null;
    // user nice system idle iowait irq softirq steal …
    const idle = f[3] + (f[4] || 0);
    const total = f.reduce((a, b) => a + b, 0);
    return { idle, total };
  } catch { return null; }
}

function _readCpuTimes() {
  const proc = _readProcStat();
  if (proc) return proc;
  const cpus = os.cpus() || [];
  if (!cpus.length) return null;
  let idle = 0, total = 0;
  for (const c of cpus) {
    const t = (c && c.times) || {};
    idle += (t.idle || 0);
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
  }
  return { idle, total };
}

function _sampleCpuPct() {
  const now = _readCpuTimes();
  if (!now) return null;
  const prev = _prevCpu;
  _prevCpu = { ...now, at: Date.now() };
  if (!prev) return null;
  const dt = now.total - prev.total;
  if (!(dt > 0)) return null;
  const didle = now.idle - prev.idle;
  return Math.max(0, Math.min(100, Math.round((1 - didle / dt) * 100)));
}

function _osPrettyName() {
  try {
    const rel = fs.readFileSync('/etc/os-release', 'utf8');
    const m = rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) return m[1];
  } catch { /* not linux / unreadable */ }
  if (process.platform === 'win32') return `Windows ${os.release()}`;
  if (process.platform === 'darwin') return `macOS ${os.release()}`;
  return `${os.type()} ${os.release()}`;
}

function _memInfo() {
  const total = os.totalmem();
  const free = os.freemem();
  const out = {
    mem_total_gb: Math.round((total / GB) * 10) / 10,
    mem_free_gb: Math.round((free / GB) * 10) / 10,
    mem_used_pct: total > 0 ? Math.round(((total - free) / total) * 100) : null,
  };
  try {
    const mi = fs.readFileSync('/proc/meminfo', 'utf8');
    const st = mi.match(/SwapTotal:\s+(\d+)/), sf = mi.match(/SwapFree:\s+(\d+)/);
    if (st && sf) {
      const t = parseInt(st[1], 10) * 1024, f = parseInt(sf[1], 10) * 1024;
      out.swap_total_gb = Math.round((t / GB) * 10) / 10;
      out.swap_used_gb = Math.round(((t - f) / GB) * 10) / 10;
    }
  } catch { /* no swap info on this platform */ }
  return out;
}

function _loadavg() {
  const la = typeof os.loadavg === 'function' ? os.loadavg() : null;
  // Windows answers [0,0,0] to every call — a reading that is not real, so it
  // is reported as null rather than a fabricated idle box.
  if (!la || (la[0] === 0 && la[1] === 0 && la[2] === 0 && process.platform === 'win32')) {
    return { load1: null, load5: null, load15: null };
  }
  return {
    load1: Math.round(la[0] * 100) / 100,
    load5: Math.round(la[1] * 100) / 100,
    load15: Math.round(la[2] * 100) / 100,
  };
}

/** The measured profile of the box this CLI is running on. */
function hostSnapshot() {
  const cpus = os.cpus() || [];
  return {
    hostname: os.hostname(),
    platform: process.platform,
    os: _osPrettyName(),
    kernel: os.release(),
    arch: os.arch(),
    cores: cpus.length || null,
    cpu_model: cpus[0] && cpus[0].model ? String(cpus[0].model).trim() : null,
    cpu_pct: _sampleCpuPct(),
    ..._loadavg(),
    ..._memInfo(),
    uptime_s: Math.round(os.uptime()),
    user: (() => { try { return os.userInfo().username; } catch { return null; } })(),
  };
}

// Prime the CPU delta at module load so the first agent turn of a session
// already has a real percentage instead of null.
try { _prevCpu = (() => { const t = _readCpuTimes(); return t ? { ...t, at: Date.now() } : null; })(); } catch { /* keep null */ }

module.exports = hostSnapshot;
module.exports.hostSnapshot = hostSnapshot;
