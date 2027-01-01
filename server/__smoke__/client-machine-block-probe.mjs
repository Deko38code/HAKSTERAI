#!/usr/bin/env node
/* client-machine-block probe — the operator's box is never reported as the server.
 *
 * Owner, 2026-12-01: "when users ask hakster to check cpu shouldnt say its our
 * dell when its really not it a different machine hakster should pick up if cli
 * is installed on any box".
 *
 * What this pins:
 *
 *   1. the CLI measures its own box (`cli/src/host-snapshot.js`) and sends it as
 *      `clientMachine` on every /api/agent/run — both from the TUI stream and
 *      from the plain CLI's three request bodies;
 *   2. the server turns that payload into an OPERATOR'S MACHINE block, and only
 *      from measured fields — an empty or hostless payload adds nothing;
 *   3. the block names the boundary explicitly: shell/exec tools run on the
 *      server host, and the operator's CPU must be answered from these figures;
 *   4. the server's own block is labelled SERVER MACHINE CONTEXT, so the model
 *      can no longer mistake it for the user's machine.
 *
 * Run: node server/__smoke__/client-machine-block-probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = (p) => fs.readFileSync(path.resolve(root, p), 'utf8');

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ── 1. the CLI side ────────────────────────────────────────────────────────
const snap = read('cli/src/host-snapshot.js');
check('host-snapshot measures hostname from os', /os\.hostname\(\)/.test(snap));
check('cpu% comes from /proc/stat deltas, not a guess', /\/proc\/stat/.test(snap) && /idle/.test(snap));
check('a missing delta reports null rather than a fake reading', /if \(!prev\) return null;/.test(snap));
check('Windows loadavg [0,0,0] is reported as null', /win32/.test(snap) && /load1: null/.test(snap));

const tui = read('cli/ui/src/hooks/useAgentStream.js');
check('TUI stream sends clientMachine on the run body', /clientMachine:\s*hostSnapshot\(\)/.test(tui));
check('TUI imports the shared snapshot module', /host-snapshot\.js/.test(tui));

const plain = read('cli/index.js');
const sends = (plain.match(/clientMachine:\s*hostSnapshot\(\)/g) || []).length;
check('plain CLI sends clientMachine on all three agent bodies', sends === 3, `found ${sends}`);

// ── 2. the server side ─────────────────────────────────────────────────────
const src = read('server/src/index.js');
const a = src.indexOf('function buildClientMachineBlock');
const b = src.indexOf("app.get('/api/machine-context'");
if (a === -1 || b === -1) { console.log('  ✗ buildClientMachineBlock missing'); process.exit(1); }
const code = src.slice(a, b);
const build = eval('(' + code.trim().replace(/;$/, '') + ')');

const sample = build({
  hostname: 'ghost-IdeaPad', os: 'Linux Mint 22.3', kernel: '6.8.0', arch: 'x64',
  cores: 8, cpu_model: 'AMD Ryzen 7 5700U', cpu_pct: 41, load1: 3.2,
  mem_total_gb: 15.5, mem_used_pct: 63, swap_used_gb: 0.4, uptime_s: 9300, user: 'ghost',
});
check('block renders the operator hostname', sample.includes('Hostname: ghost-IdeaPad'));
check('block renders measured cpu% and per-core load', /CPU 41% used/.test(sample) && /0\.40 per core/.test(sample));
check('block renders memory and swap', /15\.5 GB total, 63% used/.test(sample) && /Swap: 0\.4 GB used/.test(sample));
check('block says shell tools run on the server, not here', /shell\/exec\/file tool you call runs/.test(sample));
check('block tells the model which figures answer "my cpu"', /answer from the OPERATOR'S MACHINE figures/.test(sample));
check('block refuses to attribute the server reading to the operator', /Never report the server's hostname/.test(sample));
check('an absent measurement is omitted, not invented', !/cpu_pct|undefined|null/.test(sample));

check('no payload → no block', build(null) === '' && build({}) === '' && build({ hostname: '' }) === '');
check('host-only payload still produces a block', /Hostname: x/.test(build({ hostname: 'x' })));

check('server block is labelled SERVER MACHINE CONTEXT', /=== SERVER MACHINE CONTEXT \(the host running haksterAi/.test(src));
check('run handler reads clientMachine from the body', /maxTurns: requestedMaxTurns,\s*clientMachine\s*\}\s*=\s*req\.body/.test(src));
check('operator block is appended to the run system prompt', /buildClientMachineBlock\(clientMachine\)/.test(src));
check('operator block is withheld from customer chats', /customerDirective \? '' : buildClientMachineBlock\(clientMachine\)/.test(src));

// ── 3. device identity, and every lane the agent can run on ────────────────
// The OS string alone cannot answer "which box is this" — a Lenovo and a Dell
// both report "Linux Mint". The maker and model are read too, and the same
// block now reaches the spawned-CLI lane and the local `hakster claude` agent,
// which previously started with no machine context at all.
check('snapshot reads the maker and model from DMI', /sys_vendor/.test(snap) && /product_name/.test(snap));
check('snapshot knows bare metal from a container or VM', /function _virtualization/.test(snap) && /dockerenv/.test(snap));
check('snapshot detects a remote/pty session from /proc ancestry', /function _sessionOrigin/.test(snap) && /\/proc\/\$\{pid\}\/comm/.test(snap));
check('snapshot exposes a prompt block for local agents', /function machinePromptBlock/.test(snap) && /module\.exports\.machinePromptBlock/.test(snap));

const dev = build({
  hostname: 'ghost694', manufacturer: 'LENOVO', product: '80XS', chassis: 'notebook',
  disk_free_gb: 120, disk_total_gb: 476, ip_primary: '10.0.0.210', virtualization: 'docker',
});
check('block names the device maker and model', /Device: LENOVO 80XS \(notebook\)/.test(dev));
check('block renders disk free and the address', /Disk: 120 GB free of 476 GB/.test(dev) && /Address: 10\.0\.0\.210/.test(dev));
check('block flags a container instead of calling it bare metal', /Environment: docker \(not bare metal\)/.test(dev));
check('a bare-metal box gets no environment line', !/Environment:/.test(sample));

const managed = read('cli/src/managed-claude.js');
check('hakster claude hands the machine block to the spawned CLI', /machinePromptBlock/.test(managed) && /--append-system-prompt/.test(managed));
check('a caller\'s own appended prompt is extended, not replaced', /finalArgs\[sep \+ 1\] = /.test(managed));
check('the spawned-CLI lane in the server gets the same block', /sysPrompt \+= \[buildClientMachineBlock\(clientMachine\), getClientContextString\(sessionId\)\]/.test(src));
check('hakster machine shows the operator what the agent was told', /\.command\('machine'\)/.test(plain) && /--prompt/.test(plain));

console.log(`\nclient-machine-block probe: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
