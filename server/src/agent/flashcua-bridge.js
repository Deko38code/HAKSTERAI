/**
 * FlashCUA bridge — real-time computer use for the HaksterAI agent.
 *
 * FlashCUA (github.com/Pranjal2041/FlashCUA, Apache-2.0) is vendored at
 * vendor/flashcua. Its stack is a screen (live/desk.py), an action language
 * (live/ril.py, "RIL") and a vision-language policy served over QUIC.
 *
 * Two ways to run it from here:
 *
 *   local  — no GPU, no server: vendor/.venv python drives the vendored
 *            Desk/Hands directly, and HaksterAI's own vision model is the
 *            policy. Latency is the provider's, not FlashCUA's ~100 ms.
 *   relay  — the real thing: live/cli.py attaches to a FlashCUA live server
 *            (B300/B200, Modal or live/local.sh) and streams RIL turns.
 *            Needs live/net built with cargo; relay endpoint + key in config.
 *
 * Config: ~/.hakster/flashcua.json  (never in the repo, never in chat).
 * Nothing here logs a relay key, and host-desktop control is opt-in only.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..', '..');
const VENDOR = path.join(REPO, 'vendor', 'flashcua');
const SHIM = path.join(__dirname, 'flashcua', 'cua_local.py');
const CONFIG_PATH = path.join(os.homedir(), '.hakster', 'flashcua.json');

const DEFAULTS = {
  python: null,               // default: vendor/flashcua/.venv/bin/python
  size: '1280x736',
  machine: 'an Ubuntu Linux computer',
  cmd: 'ctrl',                // what RIL cmd! means here: ctrl or super
  display: null,              // null => managed Xvfb; ":0" etc. needs allowHostDisplay
  allowHostDisplay: false,    // the one switch that lets the agent touch a real desktop
  saveFrames: false,          // keep each screenshot in the run folder
  policy: { provider: null, model: null, maxSteps: 12, timeoutMs: 180000 },
  relay: { endpoint: null, keyFile: null },
};

const VISION_LANES = [
  ['gemini-flash', 'GEMINI_API_KEY'],
  ['gemini', 'GEMINI_API_KEY'],
  ['openai', 'OPENAI_API_KEY'],
  ['anthropic', 'ANTHROPIC_API_KEY'],
  ['openrouter', 'OPENROUTER_API_KEY'],
];

let _xvfb = null;             // { child, display, size }
let _config = null;

function config() {
  if (_config) return _config;
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`flashcua config unreadable (${CONFIG_PATH}): ${err.message}`);
  }
  _config = {
    ...DEFAULTS,
    ...file,
    policy: { ...DEFAULTS.policy, ...(file.policy || {}) },
    relay: { ...DEFAULTS.relay, ...(file.relay || {}) },
  };
  _config.python = _config.python || path.join(VENDOR, '.venv', 'bin', 'python');
  return _config;
}

function reloadConfig() { _config = null; return config(); }

function hasBin(name) {
  const dirs = (process.env.PATH || '').split(':').filter(Boolean);
  return dirs.some(d => { try { fs.accessSync(path.join(d, name), fs.constants.X_OK); return true; } catch { return false; } });
}

function runShim(args, { timeoutMs = 30000, env = {} } = {}) {
  const cfg = config();
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.python, [SHIM, ...args], {
      cwd: VENDOR,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', errput = '', done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`cua shim timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { errput += d; });
    child.on('error', e => { if (done) return; done = true; clearTimeout(timer); reject(e); });
    child.on('close', code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const line = out.trim().split('\n').filter(Boolean).pop();
      let json = null;
      try { json = JSON.parse(line); } catch {}
      if (json) return resolve(json);
      reject(new Error((errput || out || `cua shim exited ${code}`).trim().slice(0, 800)));
    });
  });
}

/** A private Xvfb of the requested size, started once and reused. */
async function ensureDisplay({ size } = {}) {
  const cfg = config();
  size = size || cfg.size;

  if (cfg.display) {
    if (!cfg.allowHostDisplay) {
      throw new Error(
        `flashcua config names display ${cfg.display} but allowHostDisplay is false. ` +
        `Set "allowHostDisplay": true in ${CONFIG_PATH} to let the agent operate a real desktop.`
      );
    }
    return cfg.display;
  }

  if (_xvfb && _xvfb.size === size && _xvfb.child.exitCode === null) return _xvfb.display;
  stopDisplay();

  const [w, h] = size.toLowerCase().split('x').map(Number);
  // Xvfb is headless; Xephyr is a nested server (a window on $DISPLAY) that needs no
  // root to start. Both are private displays: input never reaches the host desktop.
  const servers = [
    ['Xvfb', [null, '-screen', '0', `${w}x${h}x24`, '-nolisten', 'tcp']],
    ['Xephyr', [null, '-screen', `${w}x${h}`, '-ac', '-nolisten', 'tcp']],
  ].filter(([bin]) => hasBin(bin));
  if (!servers.length) {
    throw new Error(
      'no private display server (Xvfb or Xephyr) on PATH and no display configured. ' +
      'Either install Xvfb (`sudo apt install -y xvfb`) or name a real display in ' + CONFIG_PATH +
      ' with "display": ":0" and "allowHostDisplay": true.'
    );
  }

  let n = 90;
  while (n < 200 && (fs.existsSync(`/tmp/.X11-unix/X${n}`) || fs.existsSync(`/tmp/.X${n}-lock`))) n++;
  const display = `:${n}`;
  const [bin, argv] = servers[0];
  const child = spawn(bin, argv.map(a => (a === null ? display : a)), { stdio: 'ignore', detached: false });
  _xvfb = { child, display, size, bin };

  const socket = `/tmp/.X11-unix/X${n}`;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) { _xvfb = null; throw new Error(`${bin} ${display} exited (code ${child.exitCode})`); }
    if (fs.existsSync(socket)) return display;
    await new Promise(r => setTimeout(r, 60));
  }
  stopDisplay();
  throw new Error(`${bin} ${display} did not come up within 8 s`);
}

function stopDisplay() {
  if (_xvfb) {
    try { _xvfb.child.kill('SIGTERM'); } catch {}
    _xvfb = null;
  }
}

process.on('exit', stopDisplay);
process.on('SIGINT', () => { stopDisplay(); process.exit(130); });

/** One screenshot. Returns geometry + png path. */
async function look({ display, size, out } = {}) {
  const d = await ensureDisplay({ size });
  const res = await runShim(['look', '--display', d, '--size', size || config().size,
    ...(out ? ['--out', out] : [])], { timeoutMs: 20000 });
  if (!res.ok) throw new Error(res.error || 'look failed');
  return { ...res, display: d };
}

/** Carry out one RIL program, e.g. «click!511,413» or «type!"hello">key!return». */
async function act({ program, display, size, units } = {}) {
  const cfg = config();
  if (typeof program !== 'string' || !program.trim()) throw new Error('program is required');
  if (program.length > 4000) throw new Error('program longer than 4000 characters');
  // RIL only opens an event at «. Bare programs are the common case for a caller
  // that already knows the language, so wrap them instead of refusing.
  let ril = program.trim();
  if (!ril.includes('«')) ril = `«${ril}»`;
  const d = await ensureDisplay({ size });
  const res = await runShim(['act', '--display', d, '--size', size || cfg.size,
    '--cmd', cfg.cmd, '--units', units || unitsFor(size || cfg.size),
    '--step-timeout', '8', ril], { timeoutMs: 60000 });
  if (res.error) throw new Error(res.error);
  return { ...res, display: d };
}

/** Validate a RIL program without touching a display. */
async function parse(program) {
  if (typeof program !== 'string' || !program.trim()) throw new Error('program is required');
  return runShim(['parse', program], { timeoutMs: 15000 });
}

function unitsFor(size) {
  const [w, h] = String(size).toLowerCase().split('x').map(Number);
  return `${w - 1},${h - 1}`;
}

async function systemPrompt({ size, machine } = {}) {
  const cfg = config();
  const res = await runShim(['prompt', '--size', size || cfg.size,
    '--machine', machine || cfg.machine], { timeoutMs: 15000 });
  if (!res.ok) throw new Error(res.error || 'prompt failed');
  return res;
}

function pickPolicy(explicitProvider) {
  const cfg = config();
  const provider = explicitProvider || cfg.policy.provider;
  if (provider) return { provider, model: cfg.policy.model || null };
  for (const [name, envKey] of VISION_LANES) {
    if (process.env[envKey]) return { provider: name, model: cfg.policy.model || null };
  }
  // Keyless fallback: a local Ollama VLM, if one is installed.
  return { provider: 'ollama', model: cfg.policy.model || null };
}

/** «...» (or « ... ») out of a model reply. Last complete program wins. */
function extractRil(text) {
  if (!text) return null;
  const norm = text.replace(/\\u00ab/gi, '«').replace(/\\u00bb/gi, '»').replace(/\\u00AB/g, '«').replace(/\\u00BB/g, '»');
  const matches = [...norm.matchAll(/«([\s\S]*?)»/g)];
  if (!matches.length) {
    const bare = norm.match(/\b(done|fail)![\s\S]*$/);
    return bare ? bare[0].trim() : null;
  }
  // A program that escaped its own guillemets comes back wrapped once more.
  return matches[matches.length - 1][1].replace(/^\s*«/, '').replace(/»\s*$/, '').trim();
}

function isTerminal(program) {
  if (!program) return false;
  return /^\s*(done|fail)!\s*"/.test(program) || /^\s*(done|fail)!\s*$/.test(program);
}

function terminalText(program) {
  const m = program.match(/^\s*(done|fail)!\s*"([\s\S]*)"/);
  const status = program.trim().startsWith('fail') ? 'failed' : 'done';
  return { status, text: m ? m[2] : '' };
}

/**
 * The closed real-time loop: screenshot -> policy -> RIL -> act -> screenshot.
 * Local mode uses HaksterAI's vision providers as the policy.
 */
async function run({ instruction, maxSteps, timeoutMs, size, display, provider, model,
  saveFrames, machine, onEvent } = {}) {
  if (!instruction || !instruction.trim()) throw new Error('instruction is required');
  const cfg = config();
  size = size || cfg.size;
  const steps = Math.min(Math.max(Number(maxSteps || cfg.policy.maxSteps), 1), 40);
  const budget = Math.min(Math.max(Number(timeoutMs || cfg.policy.timeoutMs), 5000), 900000);
  const keep = saveFrames ?? cfg.saveFrames;

  const started = Date.now();
  const runDir = path.join(REPO, 'outputs', 'cua-runs', `run-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  if (keep) fs.mkdirSync(runDir, { recursive: true });

  const sys = await systemPrompt({ size, machine });
  const policy = pickPolicy(provider);
  const providerUsed = policy.provider;
  const modelUsed = model || policy.model || null;
  const { analyzeImage } = require('../providers');

  const emit = e => { try { onEvent && onEvent(e); } catch {} };
  const history = [];
  const actions = [];
  let lastActionAt = 0;
  let lastProgram = null;
  let final = null;

  for (let i = 1; i <= steps; i++) {
    if (Date.now() - started > budget) return finish('timeout', `stopped after ${steps > i - 1 ? i - 1 : steps} steps at the ${Math.round(budget / 1000)} s budget`);
    const shot = await look({ display, size, out: keep ? path.join(runDir, `frame-${String(i).padStart(2, '0')}.png`) : undefined });
    const sinceInput = lastActionAt ? ((Date.now() - lastActionAt) / 1000).toFixed(2) : null;
    const prompt = [
      sys.system,
      '',
      `The request: ${instruction}`,
      sinceInput ? `This screenshot was taken ${sinceInput} s after your last action.` : 'This is the first screenshot.',
      history.length ? `\nRecent turns:\n${history.slice(-10).join('\n')}` : '',
      '',
      'Answer with exactly one RIL program between « and ».',
    ].filter(Boolean).join('\n');

    let reply;
    try {
      reply = await analyzeImage({
        provider: providerUsed,
        model: modelUsed || undefined,
        prompt,
        imageBase64: fs.readFileSync(shot.png).toString('base64'),
        mimeType: 'image/png',
      });
    } catch (err) {
      return finish('policy-error', `vision policy (${providerUsed}${modelUsed ? `/${modelUsed}` : ''}) failed: ${err.message}`);
    }

    const program = extractRil(reply.content || '');
    emit({ type: 'turn', step: i, reply: (reply.content || '').slice(0, 400), program, ms: reply.latency });

    if (!program) {
      history.push(`turn ${i}: you answered with no program in « »; nothing was done.`);
      lastActionAt = Date.now();
      await new Promise(r => setTimeout(r, 400));
      continue;
    }
    if (isTerminal(program)) {
      const t = terminalText(program);
      return finish(t.status, t.text, { actions });
    }

    // FlashCUA's own lesson: a repeat inside 1 s usually undoes the first action.
    if (program === lastProgram && Date.now() - lastActionAt < 1500) {
      history.push(`turn ${i}: «${program}» was not repeated (less than 1 s since the same action); waited instead.`);
      await new Promise(r => setTimeout(r, 700));
      continue;
    }

    let outcome;
    try {
      outcome = await act({ program, display, size, units: unitsFor(size) });
    } catch (err) {
      outcome = { ok: false, steps: [{ ok: false, error: err.message }], error: err.message };
    }
    lastActionAt = Date.now();
    lastProgram = program;
    const why = outcome.ok ? null : (outcome.error || outcome.steps.map(s => s.error).filter(Boolean).join('; ') || 'refused');
    actions.push({ step: i, program, ok: outcome.ok, pointer: outcome.pointer, ...(why ? { error: why } : {}) });
    history.push(`turn ${i}: «${program}» -> ${outcome.ok ? 'carried out' : 'refused: ' + why}`);
    emit({ type: 'action', step: i, program, ok: outcome.ok, pointer: outcome.pointer, error: why });
  }

  return finish('max-steps', `stopped after ${steps} steps without a done!`, { actions });

  function finish(status, text, extra = {}) {
    const seconds = +((Date.now() - started) / 1000).toFixed(1);
    const record = {
      ok: status === 'done',
      status,
      instruction,
      text: text || '',
      actions: extra.actions || actions,
      steps: actions.length,
      seconds,
      size,
      provider: providerUsed,
      model: modelUsed || null,
      runDir: keep ? runDir : null,
    };
    if (keep) {
      try {
        fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ ...record, history }, null, 2));
      } catch {}
    }
    return record;
  }
}

/** Attach to a real FlashCUA server (needs live/net built; B300-class GPU at the far end). */
async function relayRun({ instruction, size, timeoutSec, machine, out } = {}) {
  const cfg = config();
  const endpoint = cfg.relay.endpoint;
  if (!endpoint) {
    throw new Error(`no relay endpoint. Set relay.endpoint (and relay.keyFile) in ${CONFIG_PATH} — ` +
      'that is a FlashCUA live server started with live/serve.sh or live/local.sh.');
  }
  let key = '';
  if (cfg.relay.keyFile) {
    try { key = fs.readFileSync(cfg.relay.keyFile, 'utf8').trim(); }
    catch (err) { throw new Error(`cannot read relay keyFile: ${err.message}`); }
  }
  const args = ['live/cli.py', 'run', instruction, '--relay', endpoint,
    '--size', size || cfg.size, '--timeout', String(timeoutSec || 300), '--machine', machine || cfg.machine];
  if (out) args.push('--out', out);
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.python, args, {
      cwd: VENDOR,
      env: { ...process.env, LIVE_KEY: key },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let outText = '', errText = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, ((timeoutSec || 300) + 60) * 1000);
    child.stdout.on('data', d => { outText += d.toString().replaceAll(key || '\u0000', '[key]'); });
    child.stderr.on('data', d => { errText += d.toString().replaceAll(key || '\u0000', '[key]'); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ ok: code === 0, status: code === 0 ? 'done' : 'relay-error', code,
        stdout: outText.trim().split('\n').slice(-12).join('\n').slice(0, 2000),
        stderr: errText.trim().slice(0, 1200) });
    });
  });
}

/** What can actually run here, and what has to be installed first. */
async function doctor() {
  const cfg = config();
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push({ name, ok, detail, ...(ok || !fix ? {} : { fix }) });

  add('vendor tree', fs.existsSync(path.join(VENDOR, 'live', 'desk.py')),
    fs.existsSync(VENDOR) ? VENDOR : 'missing', 'vendor/flashcua is missing from the repo');

  add('python', fs.existsSync(cfg.python), cfg.python,
    'create it: python3 -m venv vendor/flashcua/.venv && vendor/flashcua/.venv/bin/pip install numpy==2.3.5 pillow==13.0.0 python-xlib==0.33 mss==10.2.0');

  let deps = { ok: false, detail: 'not checked' };
  if (fs.existsSync(cfg.python)) {
    try {
      const r = await new Promise(resolve => {
        const c = spawn(cfg.python, ['-c', 'import numpy,PIL,Xlib,mss;print("ok")'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let o = '', e = '';
        c.stdout.on('data', d => { o += d; });
        c.stderr.on('data', d => { e += d; });
        c.on('close', code => resolve({ code, o, e }));
      });
      deps = { ok: r.code === 0, detail: r.code === 0 ? 'numpy, pillow, python-xlib, mss import' : (r.e || '').trim().split('\n').pop() };
    } catch (err) { deps = { ok: false, detail: err.message }; }
  }
  add('local runtime deps', deps.ok, deps.detail, `install into the venv: ${cfg.python} -m pip install numpy==2.3.5 pillow==13.0.0 python-xlib==0.33 mss==10.2.0`);

  const xvfb = hasBin('Xvfb') ? 'Xvfb' : hasBin('Xephyr') ? 'Xephyr' : null;
  const host = process.env.DISPLAY || null;
  add('display target', Boolean(xvfb) || Boolean(host && cfg.allowHostDisplay),
    xvfb === 'Xvfb' ? 'Xvfb available (private headless display)'
      : xvfb === 'Xephyr' ? 'Xephyr available (private nested display, no root needed)'
      : cfg.display
      ? `configured display ${cfg.display}, allowHostDisplay=${cfg.allowHostDisplay}`
      : host ? `host DISPLAY=${host} present but not permitted` : 'no display',
    !xvfb && !cfg.allowHostDisplay
      ? `sudo apt install -y xvfb, or set "display": "${host || ':0'}" and "allowHostDisplay": true in ${CONFIG_PATH}`
      : undefined);

  add('relay server config', Boolean(cfg.relay.endpoint),
    cfg.relay.endpoint ? 'endpoint configured' : 'not configured (optional: needs a GPU server)',
    cfg.relay.endpoint ? undefined : 'only needed for FlashCUA\'s own ~100 ms stack; live/serve.sh or live/local.sh');

  const built = fs.existsSync(path.join(VENDOR, 'live', 'net', 'target', 'release'));
  add('Rust link built', built, built ? 'live/net/target/release present' : 'not built',
    built ? undefined : 'cargo + Rust needed: (cd vendor/flashcua/live/net && cargo build --release --locked)');

  const policy = pickPolicy();
  const keyed = Boolean(process.env[(VISION_LANES.find(l => l[0] === policy.provider) || [])[1]]);
  add('vision policy', keyed || policy.provider === 'ollama',
    `${policy.provider}${policy.model ? '/' + policy.model : ''}${keyed ? ' (key present)' : ' (no cloud key; local Ollama VLM assumed)'}`,
    keyed ? undefined : 'set policy.provider/model in ' + CONFIG_PATH + ', or give a provider key');

  return {
    ok: checks.filter(c => ['vendor tree', 'python', 'local runtime deps'].includes(c.name)).every(c => c.ok),
    ready: checks.every(c => c.ok),
    checks,
    config: CONFIG_PATH,
    vendor: VENDOR,
    mode: cfg.relay.endpoint ? 'relay available; local loop also available' : 'local loop (HaksterAI model as policy)',
  };
}

module.exports = { doctor, look, act, parse, run, relayRun, systemPrompt, extractRil, stopDisplay, config, reloadConfig, VENDOR, CONFIG_PATH };
