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

// ── Device identity ─────────────────────────────────────────────────────────
// An OS string ("Linux Mint 22.3") is true of every Mint machine sold. The maker
// and model are what actually answer "which box is this", so they are read too.
// Linux publishes them as DMI files; Windows and macOS need one short command,
// memoised so a per-turn snapshot never pays for it more than once.
const CHASSIS = {
  3: 'desktop', 4: 'desktop', 5: 'pizza box', 6: 'desktop', 7: 'desktop',
  8: 'laptop', 9: 'laptop', 10: 'notebook', 11: 'handheld', 12: 'docking station',
  13: 'all-in-one', 14: 'sub-notebook', 15: 'space-saving', 16: 'lunchbox',
  17: 'main server', 23: 'rack server', 28: 'blade server', 30: 'tablet',
  31: 'convertible', 32: 'detachable', 35: 'mini pc',
};

const _memo = {};
let _static = null;

function _readTrim(p) {
  try { return fs.readFileSync(p, 'utf8').trim() || null; } catch { return null; }
}

function _once(key, fn) {
  if (!(key in _memo)) { try { _memo[key] = fn(); } catch { _memo[key] = null; } }
  return _memo[key];
}

/** One short external probe: bounded, silent, memoised, never throws. */
function _probe(key, cmd, args, timeout = 2500) {
  return _once(key, () => {
    const { execFileSync } = require('child_process');
    const out = execFileSync(cmd, args, {
      timeout, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').trim() || null;
  });
}

function _exists(p) {
  try { return fs.existsSync(p); } catch { return false; }
}

/**
 * What is underneath this OS: bare metal, a VM, or a container. Inside a
 * container the DMI files and load average describe the HOST, so this has to be
 * known before any of those readings are attributed to this machine.
 * Returns null where it was not measured (Windows/macOS without a probe).
 */
function _virtualization() {
  return _once('virt', () => {
    if (process.platform === 'win32') {
      const cs = _probe('win-model', 'powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_ComputerSystem).Model']);
      if (!cs) return null;
      return /virtual|vmware|kvm|hyper-v|virtualbox|qemu/i.test(cs) ? 'vm' : 'none';
    }
    if (process.platform === 'darwin') return null;
    const ver = _readTrim('/proc/version') || '';
    if (/microsoft/i.test(ver)) return 'wsl';
    if (_exists('/.dockerenv')) return 'docker';
    if (_exists('/run/.containerenv')) return 'podman';
    const cgroup = _readTrim('/proc/1/cgroup') || '';
    if (/kubepods/.test(cgroup)) return 'kubernetes';
    if (/docker/.test(cgroup)) return 'docker';
    if (/lxc/.test(cgroup)) return 'lxc';
    const cpuinfo = _readTrim('/proc/cpuinfo') || '';
    if (/\bhypervisor\b/.test(cpuinfo)) return 'vm';
    // /proc/version read fine and none of the markers matched: this is real hardware.
    return ver ? 'none' : null;
  });
}

function _deviceIdentity() {
  return _once('device', () => {
    const out = { manufacturer: null, product: null, chassis: null };
    if (process.platform === 'linux') {
      out.manufacturer = _readTrim('/sys/class/dmi/id/sys_vendor')
        || _readTrim('/sys/class/dmi/id/board_vendor');
      out.product = _readTrim('/sys/class/dmi/id/product_name')
        || _readTrim('/sys/class/dmi/id/board_name');
      const ct = parseInt(_readTrim('/sys/class/dmi/id/chassis_type') || '', 10);
      if (Number.isFinite(ct) && CHASSIS[ct]) out.chassis = CHASSIS[ct];
      // In a container or VM those DMI files describe the host, so a form factor
      // taken from them would be a wrong answer about this machine.
      const virt = _virtualization();
      if (virt && virt !== 'none' && !/server/.test(out.chassis || '')) out.chassis = null;
    } else if (process.platform === 'win32') {
      const cs = _probe('win-cs', 'powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '$c=Get-CimInstance Win32_ComputerSystem; "$($c.Manufacturer)|$($c.Model)"']);
      if (cs && cs.includes('|')) {
        const [m, p] = cs.split('|');
        out.manufacturer = m.trim() || null;
        out.product = p.trim() || null;
      } else {
        // Older Windows without PowerShell CIM still has wmic.
        const w = _probe('win-wmic', 'wmic', ['csproduct', 'get', 'vendor,name', '/value']);
        if (w) {
          const vm = (w.match(/Vendor=(.+)/) || [])[1];
          const pm = (w.match(/Name=(.+)/) || [])[1];
          out.manufacturer = vm ? vm.trim() : null;
          out.product = pm ? pm.trim() : null;
        }
      }
      const pc = _probe('win-chassis', 'powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_SystemEnclosure).ChassisTypes -join ","']);
      const first = pc ? parseInt(String(pc).split(',')[0], 10) : NaN;
      if (Number.isFinite(first) && CHASSIS[first]) out.chassis = CHASSIS[first];
    } else if (process.platform === 'darwin') {
      const model = _probe('mac-model', 'sysctl', ['-n', 'hw.model']);
      out.manufacturer = 'Apple';
      out.product = model || null;
      const m = model || '';
      if (/MacBook/i.test(m)) out.chassis = 'laptop';
      else if (/Macmini/i.test(m)) out.chassis = 'mini pc';
      else if (/iMac/i.test(m)) out.chassis = 'all-in-one';
      else if (/MacPro|MacStudio/i.test(m)) out.chassis = 'desktop';
    }
    return out;
  });
}

function _distro() {
  return _once('distro', () => {
    const out = { distro: null, distro_version: null };
    try {
      const rel = fs.readFileSync('/etc/os-release', 'utf8');
      const id = rel.match(/^ID="?([^"\n]+)"?/m);
      const ver = rel.match(/^VERSION_ID="?([^"\n]+)"?/m);
      const pretty = rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
      out.distro = pretty ? pretty[1] : (id ? id[1] : null);
      out.distro_version = ver ? ver[1] : null;
    } catch { /* not linux */ }
    if (!out.distro && process.platform === 'win32') {
      out.distro = 'Windows';
      out.distro_version = _probe('win-ver', 'cmd', ['/c', 'ver']);
    }
    if (!out.distro && process.platform === 'darwin') {
      out.distro = 'macOS';
      out.distro_version = _probe('mac-ver', 'sw_vers', ['-productVersion']);
    }
    return out;
  });
}

function _packageManager() {
  return _once('pkg', () => {
    if (process.platform === 'win32') {
      if (_probe('winget-v', 'winget', ['--version'])) return 'winget';
      return _probe('choco-v', 'choco', ['--version']) ? 'choco' : null;
    }
    if (process.platform === 'darwin') {
      return (_exists('/opt/homebrew/bin/brew') || _exists('/usr/local/bin/brew')) ? 'brew' : null;
    }
    const table = [
      ['/usr/bin/apt', 'apt'], ['/usr/bin/apt-get', 'apt'], ['/usr/bin/dnf', 'dnf'],
      ['/usr/bin/yum', 'yum'], ['/usr/bin/pacman', 'pacman'], ['/usr/bin/zypper', 'zypper'],
      ['/sbin/apk', 'apk'], ['/usr/bin/apk', 'apk'], ['/nix/var/nix/profiles/default/bin/nix', 'nix'],
    ];
    for (const [bin, name] of table) if (_exists(bin)) return name;
    return null;
  });
}

function _desktop() {
  if (process.platform === 'win32') return { desktop: 'windows', session_type: 'console' };
  if (process.platform === 'darwin') return { desktop: 'macos', session_type: 'aqua' };
  const d = String(process.env.XDG_CURRENT_DESKTOP || process.env.DESKTOP_SESSION || '').trim() || null;
  const st = String(process.env.XDG_SESSION_TYPE || '').trim()
    || (process.env.WAYLAND_DISPLAY ? 'wayland' : null)
    || (process.env.DISPLAY ? 'x11' : null)
    || (process.env.SSH_CONNECTION || process.env.SSH_CLIENT ? 'ssh' : null);
  return { desktop: d, session_type: st };
}

/**
 * How this process is attached: locally, over ssh, behind a browser terminal,
 * or spawned by a service manager. This is the difference between "the box you
 * are sitting at" and "the box the session runs on" — the exact confusion that
 * made the agent answer a Lenovo user with the Dell's load average.
 * Walked from /proc so an inherited-but-stale SSH_CONNECTION cannot fake it.
 * Returns null where the platform cannot be measured (no /proc).
 */
function _sessionOrigin() {
  return _once('origin', () => {
    if (process.platform !== 'linux') return null;
    const comm = (pid) => _readTrim(`/proc/${pid}/comm`);
    const ppidOf = (pid) => {
      const st = _readTrim(`/proc/${pid}/stat`);
      if (!st) return null;
      // pid (comm) state ppid … — comm may contain spaces, so cut after ') '.
      const rest = st.slice(st.lastIndexOf(')') + 2).split(' ');
      const ppid = parseInt(rest[1], 10);
      return Number.isFinite(ppid) ? ppid : null;
    };
    const chain = [];
    let pid = process.pid;
    for (let i = 0; i < 12 && pid && pid > 1; i++) {
      const c = comm(pid);
      if (c) chain.push(c);
      pid = ppidOf(pid);
      if (!pid) break;
    }
    if (!chain.length) return null;
    const has = (re) => chain.some((c) => re.test(c));
    if (has(/^sshd/)) {
      const peer = String(process.env.SSH_CONNECTION || '').split(' ');
      return { session_origin: 'ssh', session_peer: peer[0] || null };
    }
    if (has(/hakterm|ttyd|wetty|gotty|dsterm/i)) return { session_origin: 'browser-terminal', session_peer: null };
    if (has(/^pm2/i)) return { session_origin: 'service', session_peer: null };
    return { session_origin: 'local', session_peer: null };
  });
}

function _disk() {
  try {
    if (typeof fs.statfsSync !== 'function') return {};
    const s = fs.statfsSync(os.homedir());
    const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    if (!(total > 0)) return {};
    return {
      disk_total_gb: Math.round((total / GB) * 10) / 10,
      disk_free_gb: Math.round((free / GB) * 10) / 10,
    };
  } catch { return {}; }
}

function _primaryIp() {
  try {
    const ifaces = os.networkInterfaces() || {};
    for (const name of Object.keys(ifaces)) {
      for (const i of ifaces[name] || []) {
        if (!i.internal && i.family === 'IPv4' && i.address) return i.address;
      }
    }
  } catch { /* no interfaces readable */ }
  return null;
}

function _intl() {
  const out = { timezone: null, locale: null };
  try {
    const dtf = Intl.DateTimeFormat();
    out.locale = dtf.resolvedOptions().locale || null;
    out.timezone = dtf.resolvedOptions().timeZone || null;
  } catch { /* older runtime */ }
  return out;
}

/** Everything about this box that does not change while the process runs. */
function _staticProfile() {
  if (_static) return _static;
  _static = {
    ..._deviceIdentity(),
    ..._distro(),
    ..._desktop(),
    ..._intl(),
    package_manager: _packageManager(),
    virtualization: _virtualization(),
    ...(_sessionOrigin() || {}),
    shell: (() => {
      const s = process.env.SHELL || process.env.COMSPEC || null;
      return s ? String(s).split(/[\\/]/).pop() : null;
    })(),
    node_version: process.version,
    ..._disk(),
  };
  return _static;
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
    ip_primary: _primaryIp(),
    ..._staticProfile(),
  };
}

const ORIGIN_NOTE = {
  ssh: 'an SSH session — the operator may be typing from another machine; if they ask "which box", name this hostname and say it is the machine the session runs on.',
  'browser-terminal': 'a browser terminal attached to this host — the operator\'s own computer can be a different machine; name this hostname and say it is the machine the session runs on.',
  service: 'spawned by the HaksterAI service — the operator is usually reaching it from another device; name this hostname and say it is the machine the session runs on.',
  local: 'a local shell on this machine.',
};

/**
 * A compact system-prompt block describing the machine the agent is about to
 * run on. Empty string only if even the hostname could not be read.
 *
 * Owner, 2026-12-01: "when users ask hakster to check cpu shouldnt say its our
 * dell when its really not it a different machine". An agent with no machine
 * block falls back to whatever host it can see; this gives it the right one and
 * states the boundary in the same breath.
 */
function machinePromptBlock(snap) {
  const m = (snap && typeof snap === 'object') ? snap : hostSnapshot();
  const host = typeof m.hostname === 'string' && m.hostname.trim() ? m.hostname.trim() : null;
  if (!host) return '';
  const bits = [];
  const device = [m.manufacturer, m.product].filter(Boolean).join(' ');
  bits.push(`Hostname: ${host}`);
  if (device || m.chassis) bits.push(`Device: ${device || 'unknown'}${m.chassis ? ` (${m.chassis})` : ''}`);
  const osBits = [m.os, m.kernel ? `kernel ${m.kernel}` : null, m.arch].filter(Boolean);
  const extra = [m.shell ? `shell ${m.shell}` : null, m.package_manager].filter(Boolean);
  if (osBits.length) bits.push(`OS: ${osBits.join(', ')}${extra.length ? ` | ${extra.join(' | ')}` : ''}`);
  if (m.cores || m.cpu_model) bits.push(`CPU: ${m.cpu_model || 'unknown'}, ${m.cores || '?'} cores`);
  if (typeof m.mem_total_gb === 'number') bits.push(`Memory: ${m.mem_total_gb} GB`);
  const virt = typeof m.virtualization === 'string' ? m.virtualization : null;
  if (virt && virt !== 'none') {
    bits.push(`Environment: ${virt === 'wsl' ? 'WSL on Windows' : `${virt} (not bare metal)`}`);
  }
  const tail = [m.user ? `user ${m.user}` : null, m.ip_primary || null, m.timezone || null].filter(Boolean);
  if (tail.length) bits.push(tail.join(' | '));
  const origin = ORIGIN_NOTE[m.session_origin];
  return [
    '',
    '=== THIS MACHINE (the box this session runs on) ===',
    bits.join('\n'),
    '',
    'Every shell, file and exec tool you call runs on THIS machine.',
    '- When the operator asks about "my machine", "my cpu", "my ram", "my OS" or',
    '  "which box", answer from the figures above — and for live load, memory or',
    '  disk, measure it now instead of guessing.',
    '- Never report a different host\'s readings as the operator\'s machine.',
    origin ? `- This session is ${origin}` : '',
    '=== END THIS MACHINE ===',
    '',
  ].filter((l) => l !== '').join('\n');
}

// Prime the CPU delta at module load so the first agent turn of a session
// already has a real percentage instead of null.
try { _prevCpu = (() => { const t = _readCpuTimes(); return t ? { ...t, at: Date.now() } : null; })(); } catch { /* keep null */ }

module.exports = hostSnapshot;
module.exports.hostSnapshot = hostSnapshot;
module.exports.machinePromptBlock = machinePromptBlock;
