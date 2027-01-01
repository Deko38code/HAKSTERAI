/* host-snapshot — the machine the CLI is installed on, measured on that box.
 *
 * Owner, 2026-12-01: "when users ask hakster to check cpu shouldnt say its our
 * dell when its really not it a different machine hakster should pick up if cli
 * is installed on any box".
 *
 * What this pins:
 *   1. the reading is this box's, taken from os + /proc, not a constant;
 *   2. a figure that cannot be measured here is null — never a fabricated 0;
 *   3. device identity (maker, model, form factor) is read so "which box" has
 *      an answer that an OS string alone cannot give;
 *   4. the prompt block names the machine, states that tools run on it, and
 *      carries nothing secret;
 *   5. a payload with no hostname yields no block at all.
 *
 * Run: node --test cli/src/__tests__/host-snapshot.test.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const modPath = path.join(__dirname, '..', 'host-snapshot.js');
// Fresh module per suite: the CPU delta is primed at load, so a cached copy
// would hide whether the first real reading behaves.
delete require.cache[require.resolve(modPath)];
const hostSnapshot = require(modPath);
const { machinePromptBlock } = require(modPath);

const snap = hostSnapshot();

test('reads this box, not a constant', () => {
  assert.strictEqual(snap.hostname, os.hostname());
  assert.strictEqual(snap.platform, process.platform);
  assert.strictEqual(snap.arch, os.arch());
  assert.strictEqual(snap.cores, (os.cpus() || []).length || null);
});

test('every field is a measured value, null, or absent — never NaN/undefined', () => {
  for (const [k, v] of Object.entries(snap)) {
    assert.notStrictEqual(v, undefined, `${k} must be absent rather than undefined`);
    if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} must be finite, got ${v}`);
    assert.notStrictEqual(v, 'NaN', `${k} must not stringify NaN`);
  }
});

test('a figure this platform cannot measure is null, not a fake zero', () => {
  // Windows answers [0,0,0] to loadavg on every call; that is not an idle box.
  if (process.platform === 'win32') {
    assert.strictEqual(snap.load1, null);
    assert.strictEqual(snap.load5, null);
    assert.strictEqual(snap.load15, null);
  } else {
    assert.ok(snap.load1 === null || typeof snap.load1 === 'number');
  }
});

test('cpu% is a real percentage or null, never invented', () => {
  assert.ok(snap.cpu_pct === null || (snap.cpu_pct >= 0 && snap.cpu_pct <= 100),
    `cpu_pct out of range: ${snap.cpu_pct}`);
});

test('memory is reported in GB with a bounded percentage', () => {
  assert.ok(snap.mem_total_gb > 0);
  assert.ok(snap.mem_used_pct >= 0 && snap.mem_used_pct <= 100);
});

test('device identity gives "which box" an answer beyond the OS string', () => {
  if (process.platform === 'linux' && fs.existsSync('/sys/class/dmi/id/product_name')) {
    assert.ok(typeof snap.manufacturer === 'string' && snap.manufacturer.length > 0,
      'a Linux box with readable DMI must report its maker');
    assert.ok(typeof snap.product === 'string' && snap.product.length > 0,
      'a Linux box with readable DMI must report its model');
  }
  const CHASSIS = ['desktop', 'laptop', 'notebook', 'handheld', 'docking station', 'all-in-one',
    'sub-notebook', 'space-saving', 'lunchbox', 'main server', 'rack server', 'blade server',
    'tablet', 'convertible', 'detachable', 'mini pc', 'pizza box'];
  if (snap.chassis !== null && snap.chassis !== undefined) assert.ok(CHASSIS.includes(snap.chassis), snap.chassis);
});

test('virtualization is a known state or unmeasured', () => {
  assert.ok([null, 'none', 'vm', 'docker', 'podman', 'lxc', 'kubernetes', 'wsl'].includes(snap.virtualization),
    String(snap.virtualization));
});

test('session origin is measured from the process tree on Linux', () => {
  if (process.platform !== 'linux') return;
  assert.ok(['local', 'ssh', 'browser-terminal', 'service', null].includes(snap.session_origin),
    String(snap.session_origin));
});

test('the prompt block names this machine and the boundary', () => {
  const block = machinePromptBlock(snap);
  assert.ok(block.includes(snap.hostname), 'block must name the host');
  assert.match(block, /runs on THIS machine/);
  assert.match(block, /Never report a different host/);
  assert.match(block, /which box/);
  if (snap.product) assert.ok(block.includes(snap.product), 'block must carry the device model');
});

test('the prompt block carries no secret', () => {
  const block = machinePromptBlock(snap).toLowerCase();
  for (const word of ['apikey', 'api_key', 'token', 'password', 'secret', 'authorization', 'bearer']) {
    assert.ok(!block.includes(word), `machine block must not mention ${word}`);
  }
});

test('no hostname means no block, not a half-filled one', () => {
  assert.strictEqual(machinePromptBlock({}), '');
  assert.strictEqual(machinePromptBlock({ hostname: '   ' }), '');
  assert.match(machinePromptBlock({ hostname: 'tiny' }), /Hostname: tiny/);
});

test('a caller with no reading gets a live one, not an empty block', () => {
  // The local agents call this with no argument; measuring on demand is the
  // point, so "nothing passed" must still describe this box.
  assert.ok(machinePromptBlock(null).includes(os.hostname()));
});

test('a container is flagged so its figures are not read as bare metal', () => {
  const block = machinePromptBlock({ hostname: 'h', virtualization: 'docker' });
  assert.match(block, /docker \(not bare metal\)/);
});
