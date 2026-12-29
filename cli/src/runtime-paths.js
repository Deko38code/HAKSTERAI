/* runtime-paths.js — where a runtime can live, and how to find one.
 *
 * Owner, 2026-11-25: "so can we add node to it so evething whats needed to run
 * come plug and play" / "like make the install xheck if users have whats needed
 * if not install". The installer (`install.sh` at the repo root) brings Node and
 * Bun into ~/.hakster/runtime when a machine has none — so anything the CLI
 * spawns must look in that runtime as well as on PATH.
 *
 * Nothing here installs, writes or changes a PATH entry. It only answers
 * "where is this executable?", preferring what the machine already has (§2:
 * never move or replace a working tool).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { homeDir, haksterDir } = require('./home-dir');

/** Where our installer puts the runtimes it had to bring. */
function runtimeRoot(env = process.env) {
  const override = String(env.HAKSTER_RUNTIME || '').trim();
  return override ? path.resolve(override) : path.join(haksterDir(), 'runtime');
}

function isExecutableFile(file) {
  try {
    const st = fs.statSync(file); // follows the symlink npm writes in .bin/
    if (!st.isFile()) return false;
    // Windows shims (.cmd/.bat) are plain text and carry no exec bits.
    if (process.platform === 'win32') return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function names(bin, platform = process.platform) {
  return platform === 'win32' ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bat`, bin] : [bin];
}

/** `bin` on PATH, or null. Does not execute it. */
function findOnPath(bin, env = process.env) {
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names(bin)) {
      const full = path.join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

/**
 * Where Bun's own installers write on Windows.
 *
 * Owner, 2026-11-26 (Surface Pro): `hakster` opened the OLD Ink screen — input
 * bar, no grids, no logo — because this function only looked at PATH and our
 * own runtime folder. Bun was installed somewhere else on that machine, so the
 * paid dashboard was skipped in silence. PATH in a PowerShell session is often
 * stale after a fresh install, so these are checked directly, most likely
 * first. Read-only: nothing here installs, moves or edits anything.
 */
function wellKnownBun(env = process.env, platform = process.platform) {
  if (platform !== 'win32') {
    // bun.sh/install.sh — the official Unix installer — writes the real binary
    // to ~/.bun/bin. A non-login shell, or a PATH that puts a broken npm stub
    // first (as on this Dell: ~/.npm-global/bin/bun is a 450-byte postinstall
    // stub), hides it, and findSupportedBun would then have nothing usable to
    // fall back to. Checked directly, most likely first. Read-only like the
    // Windows list: nothing is installed, moved or edited here.
    const unixHome = String((env && (env.HAKSTER_HOME || env.HOME)) || '').trim();
    // No home in the environment means the caller is asking "with exactly this
    // env, where would Bun be?" — answering from the real home would make that
    // unanswerable, so nothing is guessed (see installer-plug-and-play tests).
    if (!unixHome) return [];
    return names('bun', platform).map((n) => path.join(unixHome, '.bun', 'bin', n));
  }
  const home = homeDir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const dirs = [
    path.join(home, '.bun', 'bin'), // bun.sh/install.ps1 (the official one)
    path.join(localAppData, 'Programs', 'bun'), // newer installer / winget
    path.join(home, 'scoop', 'shims'), // scoop
    path.join(appData, 'npm'), // npm install -g bun
    path.join(programFiles, 'Bun'),
  ];
  const out = [];
  for (const dir of dirs) {
    for (const name of names('bun', platform)) out.push(path.join(dir, name));
  }
  return out;
}

/**
 * Every Bun this machine could run, in the order they should be tried: PATH,
 * then the one our installer brought, then the Windows locations its own
 * installers write to. Answers paths only — never installs or runs anything
 * (§11: no auto-changes).
 */
function bunCandidates(env = process.env) {
  const out = [];
  const add = (p) => { if (p && !out.includes(p)) out.push(p); };

  add(findOnPath('bun', env));

  const root = runtimeRoot(env);
  // The bun package ships the real executable here on every platform (it is
  // named bun.exe even on Linux); on Windows this is preferred over npm's .cmd
  // shim, which needs a shell to start.
  for (const name of names('bun')) add(path.join(root, 'bun', 'node_modules', 'bun', 'bin', name));
  // install.sh / install.ps1: npm install --prefix <root>/bun bun@<version>
  for (const name of names('bun')) add(path.join(root, 'bun', 'node_modules', '.bin', name));
  // A bootstrapped Node tree can also carry one; checked newest-first.
  let dirs = [];
  try { dirs = fs.readdirSync(root).filter((d) => d.startsWith('node-')).sort().reverse(); } catch { /* none */ }
  for (const d of dirs) {
    for (const name of names('bun')) add(path.join(root, d, 'bin', name));
  }
  // Windows installers that PATH may not reflect in this session (see
  // wellKnownBun). Last, so a working PATH or our own runtime always wins.
  for (const candidate of wellKnownBun(env)) add(candidate);

  return out.filter((p) => isExecutableFile(p));
}

/** Bun: the first place it can live. Returns a path or null. */
function findBun(env = process.env) {
  const found = bunCandidates(env);
  return found.length ? found[0] : null;
}

/**
 * `[major, minor, patch]` from `bun --version`, or null when it cannot answer.
 *
 * Being installed is not the same as being usable: the dashboard's renderer
 * (@opentui/core 0.9.x) declares `bun >= 1.3.14`, and an older Bun loads the
 * bundle and then dies inside the native library. A .cmd/.bat shim (Windows
 * npm) only starts through a shell, so that case is run through one.
 */
function bunVersion(file, opts = {}) {
  const { spawnSync } = require('child_process');
  const timeout = opts.timeoutMs === undefined ? 5000 : opts.timeoutMs;
  try {
    const shim = /\.(cmd|bat)$/i.test(String(file || ''));
    const common = { encoding: 'utf8', timeout, windowsHide: true };
    const r = shim
      ? spawnSync(`"${file}" --version`, { ...common, shell: true })
      : spawnSync(file, ['--version'], common);
    const m = String((r && r.stdout) || '').trim().match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  } catch { return null; }
}

/** `v` is at least `min`, component by component. */
function atLeast(v, min) {
  for (let i = 0; i < min.length; i += 1) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

/**
 * The Bun floor for THIS machine, not one number for every box.
 *
 * @opentui/core declares `bun >= 1.3.14`, and that is the floor everywhere the
 * renderer can actually load. Windows on ARM is the exception the vendor
 * documents: Bun 1.3 has no FFI there, and the dashboard's renderer is a native
 * library loaded through bun:ffi — so a 1.3.x Bun on an arm64 Surface Pro passes
 * a version check, starts the bundle, and dies at the first native call. That is
 * the "input bar, no grids, nothing responds" screen the owner hit on his
 * Surface Pro (2026-11-26). Bun 1.4.0 added FFI on win32-arm64.
 */
function minBunFor(platform = process.platform, arch = process.arch) {
  if (platform === 'win32' && arch === 'arm64') return [1, 4, 0];
  return [1, 3, 14];
}

/**
 * The first Bun that can actually run the dashboard's renderer.
 *
 * The machine's own Bun is tried first — but an OLD one must not shadow a
 * supported one our own installer brought. That is exactly what happened on a
 * Windows box with an early Bun still on PATH: the installer said "Bun is
 * already here", the launcher refused that Bun for being below the renderer's
 * floor, and the paid dashboard was replaced by the input-only Ink screen while
 * every step reported success (Surface Pro, 2026-11-26). So every candidate is
 * measured and the unusable ones are skipped, with what was skipped reported.
 *
 * Returns { path, version, skipped }. `path` is null when nothing usable exists;
 * `skipped` holds the Buns that were found and refused, for an honest message.
 */
function findSupportedBun(min, env = process.env, opts = {}) {
  const skipped = [];
  let unmeasurable = null;
  for (const candidate of bunCandidates(env)) {
    const v = bunVersion(candidate, opts);
    if (!v) {
      // A shim that will not answer --version cannot start the TUI either, but
      // it is kept as a last resort rather than claimed usable up front.
      if (!unmeasurable) unmeasurable = { path: candidate, version: null };
      continue;
    }
    if (!atLeast(v, min)) { skipped.push({ path: candidate, version: v }); continue; }
    return { path: candidate, version: v, skipped };
  }
  if (unmeasurable) return { path: unmeasurable.path, version: null, skipped };
  return { path: null, version: null, skipped };
}

/**
 * The directory a package actually resolves from, as the loader sees it.
 *
 * `@opentui/core` imports its platform renderer (`@opentui/core-<os>-<arch>`)
 * from ITS OWN location, not from the launcher's. A global npm install can put
 * core under `<prefix>/lib/node_modules/hakster-cli/node_modules` or flat under
 * `<prefix>/node_modules`, and a package present in one tree is invisible from
 * the other. A check that only looks from the launcher's own directory reports
 * "installed" for a renderer the core cannot load — and the dashboard then dies
 * the instant it opens, with every check above it reporting success. So the
 * search starts where core lives and walks up exactly as Node/Bun do, then falls
 * back to the launcher's own paths.
 */
function packageDir(name, env = process.env, opts = {}) {
  // opts.paths lets a test answer the question for a tree the running process is
  // not inside; production always uses the real loader's list.
  const searchPaths = (n) => {
    if (typeof opts.paths === 'function') return opts.paths(n) || [];
    try { return require.resolve.paths(n) || []; } catch { return []; }
  };
  const paths = searchPaths('@opentui/core');
  const roots = [];
  let coreRoot = null;
  for (const dir of paths) {
    if (fs.existsSync(path.join(dir, '@opentui', 'core', 'package.json'))) { coreRoot = dir; break; }
  }
  if (coreRoot) {
    roots.push(coreRoot);
    let at = coreRoot;
    for (let i = 0; i < 6; i += 1) {
      const next = path.dirname(at.replace(/[\\/]node_modules$/, ''));
      if (!next || next === at) break;
      at = next;
      roots.push(path.join(at, 'node_modules'));
    }
  }
  for (const dir of searchPaths(name)) roots.push(dir);
  const seen = new Set();
  for (const dir of roots) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (fs.existsSync(path.join(dir, name, 'package.json'))) return path.join(dir, name);
  }
  return null;
}

/**
 * The native renderer library this OS/CPU needs, and where it actually is.
 *
 * `@opentui/core` finds it by importing `@opentui/core-<os>-<arch>` from its own
 * directory, which is the one thing a global npm install can place differently
 * from what any path check here assumes. The library file itself is always
 * `<package>/libopentui.so` (darwin: `.dylib`, win32: `opentui.dll`) and the
 * package's own `index.bun.js` imports exactly that file, so the name is read
 * from there and only defaulted when it cannot be read.
 *
 * The launcher passes this back as OPENTUI_LIB_PATH, which the core honours
 * before any resolution — so a renderer that is on disk but in another
 * node_modules tree loads anyway. Nothing is installed, moved or edited (§11).
 */
function nativeLibrary(platform = process.platform, arch = process.arch, env = process.env) {
  const libName = { linux: 'libopentui.so', darwin: 'libopentui.dylib', win32: 'opentui.dll' }[platform] || '';
  // Mirrors the core's own choice: glibc unless OPENTUI_LIBC says musl.
  const names = platform === 'linux'
    ? (String(env.OPENTUI_LIBC || '') === 'musl'
      ? [`@opentui/core-linux-${arch}-musl`, `@opentui/core-linux-${arch}`]
      : [`@opentui/core-linux-${arch}`, `@opentui/core-linux-${arch}-musl`])
    : [`@opentui/core-${platform}-${arch}`];
  for (const name of names) {
    const dir = packageDir(name, env);
    if (!dir) continue;
    let file = '';
    try {
      const entry = fs.readFileSync(path.join(dir, 'index.bun.js'), 'utf8');
      const m = entry.match(/import\(\s*["']\.\/([^"']+)["']/);
      if (m) file = path.join(dir, m[1]);
    } catch { /* no entry file: use the platform default name */ }
    if (!file && libName) file = path.join(dir, libName);
    if (file && fs.existsSync(file)) return { package: name, dir, file };
  }
  return null;
}

/**
 * Run one probe script through the chosen Bun, with the script as a FILE.
 *
 * The text used to travel as `-e "<script>"` inside a shell string, which is
 * only safe while it happens to contain nothing the shell reads. The native
 * probe's regex carries escaped double quotes, so on the npm `.cmd` shim
 * branch (shell: true — the normal Windows install) the shell answered
 * `Syntax error: "(" unexpected`; the probe then reported a healthy renderer
 * as broken and the launcher fell back to the old Ink screen: input bar, no
 * grids, no spinner, no reply — the Surface Pro (owner, 2026-11-26). Measured
 * on this box before the fix: shell branch exit 2, the same script as argv
 * exit 0 / HAKSTER_NATIVE_OK.
 *
 * So the script is written to a temp .mjs (mode 600, removed in `finally`) and
 * the Bun is handed a path: `bun <file>`, or `"bun.cmd" "<file>"` for a shim.
 * No script text is ever parsed by a shell again, and `require()` still works
 * inside it because Bun allows require from an ES module.
 */
function runProbeScript(bunPath, text, opts = {}) {
  const { spawnSync } = require('child_process');
  const os = require('os');
  const file = path.join(os.tmpdir(),
    `hakster-probe-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.mjs`);
  const shim = /\.(cmd|bat)$/i.test(String(bunPath || ''));
  const common = {
    encoding: 'utf8', timeout: opts.timeoutMs, windowsHide: true,
    env: opts.env || process.env,
  };
  if (opts.cwd) common.cwd = opts.cwd;
  try {
    fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
    return shim
      ? spawnSync(`"${bunPath}" "${file}"`, { ...common, shell: true })
      : spawnSync(bunPath, [file], common);
  } finally {
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
}

/**
 * Does the dashboard bundle actually load under this Bun?
 *
 * The launcher can check files all day; only the chosen Bun knows whether the
 * bundle and its native renderer load. This runs the import the TUI itself runs
 * — the bundle, not a renderer — so a crash is answered with a real reason
 * instead of "it exited" (§10, §13, §50.1). Bounded, read-only, no installs.
 *
 * Returns { ok, reason }. ok is true when the bundle imported, false when the
 * Bun named a reason, and null when nothing could be measured.
 */
function probeBundle(bunPath, cliDir, opts = {}) {
  const timeout = opts.timeoutMs === undefined ? 20000 : opts.timeoutMs;
  // An absolute file URL, because the script no longer runs from cliDir — it
  // runs from a temp file (§ runProbeScript). A Windows path in JSON is all
  // forward slashes in a URL, so nothing here can be re-parsed by a shell.
  let entryUrl = path.join(cliDir, 'ui-fb.mjs');
  try { entryUrl = require('url').pathToFileURL(entryUrl).href; } catch { /* older node: plain path */ }
  const script = "try{await import(" + JSON.stringify(entryUrl) + ");console.log('HAKSTER_PROBE_OK')}"
    + "catch(e){console.error(String((e&&e.message)||e));process.exit(3)}";
  try {
    const r = runProbeScript(bunPath, script, { timeoutMs: timeout, env: opts.env, cwd: cliDir });
    if (r && r.status === 0 && String(r.stdout || '').includes('HAKSTER_PROBE_OK')) return { ok: true, reason: '' };
    const line = String((r && (r.stderr || r.stdout)) || '').trim()
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
    return { ok: false, reason: line || `the probe exited ${r && r.status}` };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}


/**
 * Can this Bun actually LOAD the dashboard's native renderer?
 *
 * `probeBundle` answers a different question: the JavaScript imports. A Bun
 * without FFI (1.3 on Windows arm64), or a renderer whose own DLL dependencies
 * are missing, imports the bundle perfectly and then dies at the first native
 * call — which the operator sees as a dashboard that opens and vanishes, or an
 * input bar with nothing in it. This runs the load itself through `bun:ffi`, so
 * that failure is named before the screen is taken (§10, §13, §50.1).
 *
 * The path travels in the environment, never in the script text: a Windows path
 * with spaces or quotes must not be re-parsed by a shell. Bounded and read-only;
 * loading a library runs none of the dashboard.
 *
 * Returns { ok, reason } — ok true when the library loaded, false when the Bun
 * said why, null when there was nothing to measure.
 */
function probeNative(bunPath, libFile, opts = {}) {
  const timeout = opts.timeoutMs === undefined ? 15000 : opts.timeoutMs;
  if (!libFile) return { ok: null, reason: 'no native library was resolved for this platform' };
  // bun:ffi refuses an empty symbol map ("Expected at least one symbol"), so one
  // throwaway name is declared. A library that OPENS answers `Symbol "x" not
  // found in "lib"` — that IS the proof we want, and it is told apart inside the
  // Bun, where the message is generated, from a library that will not open at
  // all (`Failed to open library …`, a missing DLL dependency, or `bun:ffi`
  // itself absent on Bun 1.3 / Windows arm64).
  const script = "try{const{dlopen}=require('bun:ffi');"
    + "try{dlopen(process.env.HAKSTER_NATIVE_PROBE,{__hakster_probe__:{args:[],returns:'void'}})}"
    + "catch(e){const m=String((e&&e.message)||e);"
    + "if(!/Symbol\\s+\"[^\"]*\"\\s+not found in/.test(m))throw e}"
    + "console.log('HAKSTER_NATIVE_OK')}"
    + "catch(e){console.error(String((e&&e.message)||e));process.exit(4)}";
  const env = { ...(opts.env || process.env), HAKSTER_NATIVE_PROBE: String(libFile) };
  try {
    const r = runProbeScript(bunPath, script, { timeoutMs: timeout, env });
    if (r && r.status === 0 && String(r.stdout || '').includes('HAKSTER_NATIVE_OK')) return { ok: true, reason: '' };
    const line = String((r && (r.stderr || r.stdout)) || '').trim()
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ');
    return { ok: false, reason: line || `the load probe exited ${r && r.status}` };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
}

/** Node: PATH first, then the installer's runtime. Returns a path or null. */
function findNode(env = process.env) {
  const onPath = findOnPath('node', env);
  if (onPath) return onPath;
  const root = runtimeRoot(env);
  let dirs = [];
  try { dirs = fs.readdirSync(root).filter((d) => d.startsWith('node-')).sort().reverse(); } catch { /* none */ }
  for (const d of dirs) {
    for (const name of names('node')) {
      const full = path.join(root, d, 'bin', name);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

module.exports = {
  runtimeRoot, findOnPath, findBun, findNode, isExecutableFile, wellKnownBun,
  bunCandidates, bunVersion, findSupportedBun, atLeast, packageDir, probeBundle, probeNative,
  nativeLibrary, minBunFor,
};
