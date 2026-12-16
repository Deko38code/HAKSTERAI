// ssh-alias-include-probe — pins the Include-following in sshAliasHost.
//
// Why: the Dell's LAN address is DHCP, so it moved out of `~/.ssh/config` into
// `~/.ssh/config.d/dell-host.conf` and `Host dell` reaches it with Include.
// A parser that only scans HostName inside the alias block finds nothing and
// silently falls back to a stale literal — the CLI would then probe the Dell's
// old address while `ssh dell` itself worked. This slices the real function out
// of server/src/bankSync.js and exercises it against fixtures.
//
// Run: node server/__smoke__/ssh-alias-include-probe.mjs

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const SRC = new URL('../src/bankSync.js', import.meta.url);
const src = fs.readFileSync(SRC, 'utf8');

const start = src.indexOf('function sshAliasHost(alias) {');
if (start < 0) {
  console.error('✗ sshAliasHost not found in server/src/bankSync.js');
  process.exit(1);
}
const end = src.indexOf('\n}\n', start);
if (end < 0) {
  console.error('✗ sshAliasHost body not terminated');
  process.exit(1);
}
const body = src.slice(start, end + 3);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-alias-probe-'));
let pass = 0;
let fail = 0;

function check(name, got, want) {
  if (got === want) { pass++; console.log(`✓ ${name}: ${JSON.stringify(got)}`); }
  else { fail++; console.log(`✗ ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); }
}

// Build the function against a throwaway home so `~` expands somewhere safe.
function load(fixtures) {
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const ssh = path.join(home, '.ssh');
  fs.mkdirSync(ssh, { recursive: true });
  for (const [rel, content] of Object.entries(fixtures)) {
    const p = path.join(home, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  const fakeRequire = (m) => (m === 'os' ? { ...os, homedir: () => home } : require(m));
  // eslint-disable-next-line no-new-func
  return new Function('fs', 'path', 'require', `${body}\nreturn sshAliasHost;`)(fs, path, fakeRequire);
}

// 1. Include inside the alias block resolves to the drop-in's HostName.
check(
  'include inside Host dell',
  load({
    '.ssh/config': 'Host dell\n    Include ~/.ssh/config.d/dell-host.conf\n    User ghost\n',
    '.ssh/config.d/dell-host.conf': 'HostName 10.0.0.187\n',
  })('dell'),
  '10.0.0.187'
);

// 2. A plain HostName still wins where it is written directly.
check(
  'plain hostname',
  load({ '.ssh/config': 'Host dell\n    HostName 10.0.0.131\n    User ghost\n' })('dell'),
  '10.0.0.131'
);

// 3. A different alias is not picked up.
check(
  'other alias ignored',
  load({ '.ssh/config': 'Host dell\n    HostName 10.0.0.187\n' })('mint'),
  null
);

// 4. An included file that opens its own Host block does not lend its HostName
//    to the alias that included it (no hijack).
check(
  'include with its own Host does not hijack',
  load({
    '.ssh/config': 'Host dell\n    Include ~/.ssh/config.d/other.conf\n    User ghost\n',
    '.ssh/config.d/other.conf': 'Host jump\n    HostName 192.168.99.9\n',
  })('dell'),
  null
);

// 5. An include outside any alias block is not searched for that alias.
check(
  'global include ignored',
  load({
    '.ssh/config': 'Include ~/.ssh/config.d/dell-host.conf\nHost dell\n    User ghost\n',
    '.ssh/config.d/dell-host.conf': 'HostName 10.0.0.187\n',
  })('dell'),
  null
);

// 6. A self-referencing include terminates instead of recursing forever.
check(
  'self include terminates',
  load({ '.ssh/config': 'Host dell\n    Include ~/.ssh/config\n' })('dell'),
  null
);

// 7. A missing ssh config is not an error.
check('no ssh config', load({ '.ssh/config': '' })('dell'), null);

// 8. The real Lenovo shape, end to end: alias + drop-in holding the live address.
check(
  'lenovo shape',
  load({
    '.ssh/config': [
      'Host parrot', '    HostName 10.0.0.251', '    User ghost694',
      'Host dell', '    Include ~/.ssh/config.d/dell-host.conf', '    User ghost', '',
      'Host 10.0.0.187', '    User ghost', '    IdentityFile ~/.ssh/id_ed25519', '',
    ].join('\n'),
    '.ssh/config.d/dell-host.conf': 'HostName 10.0.0.44\n',
  })('dell'),
  '10.0.0.44'
);

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} ${pass}/${pass + fail} checks`);
process.exit(fail === 0 ? 0 : 1);
