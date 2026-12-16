#!/usr/bin/env node
// shell-timeout-probe — proves the shell timeout fix on both layers.
//
// The bug: exec_shell read ONLY `timeout_ms` (defaulting to 15 s) and a hard
// 120 s cap, so a caller asking for 300 s was silently given 15 s and killed
// mid-flight. cli/tools.js ignored the caller's budget entirely and hard-killed
// at a fixed 120 s. Both looked like "bash tools never finish, they time out".
//
// Run: node server/__smoke__/shell-timeout-probe.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const PROVIDERS = path.join(ROOT, 'server/src/providers.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`); }
};

console.log('— server: normalizeShellTimeoutMs —');
const src = fs.readFileSync(PROVIDERS, 'utf8');
const start = src.indexOf('const SHELL_TIMEOUT_DEFAULT_MS');
const end = src.indexOf('\n}\n', start);
ok('helper is present in providers.js', start > 0 && end > start);
const helperSrc = src.slice(start, end + 3);
const normalizeShellTimeoutMs = new Function(`${helperSrc}; return normalizeShellTimeoutMs;`)();

ok('no args → 60 s default (was 15 s)', normalizeShellTimeoutMs({}) === 60000, String(normalizeShellTimeoutMs({})));
ok('timeout_ms 300000 honoured', normalizeShellTimeoutMs({ timeout_ms: 300000 }) === 300000);
ok('bare timeout:300 read as SECONDS → 300 s (was ignored → 15 s)', normalizeShellTimeoutMs({ timeout: 300 }) === 300000, String(normalizeShellTimeoutMs({ timeout: 300 })));
ok('timeout: 45000 read as ms', normalizeShellTimeoutMs({ timeout: 45000 }) === 45000);
ok('timeout_s: 120 → 120 s', normalizeShellTimeoutMs({ timeout_s: 120 }) === 120000);
ok('absent → fallback', normalizeShellTimeoutMs({ command: 'ls' }, 60000) === 60000);
ok('garbage → fallback', normalizeShellTimeoutMs({ timeout_ms: 'abc' }) === 60000);
ok('over max clamps to 300 s', normalizeShellTimeoutMs({ timeout_ms: 900000 }) === 300000);
ok('timeout_ms: 5 is 5 ms, floored to 1 s', normalizeShellTimeoutMs({ timeout_ms: 5 }) === 1000, String(normalizeShellTimeoutMs({ timeout_ms: 5 })));
ok('bare timeout: 5 is 5 SECONDS', normalizeShellTimeoutMs({ timeout: 5 }) === 5000, String(normalizeShellTimeoutMs({ timeout: 5 })));

console.log('— server: exec_shell wiring —');
ok('the 15 s default is gone', !/args\.timeout_ms \|\| 15000/.test(src));
ok('the 120 s cap is gone from exec_shell', !/Math\.min\(Math\.max\(requestedTimeout, 1000\), 120000\)/.test(src));
ok('exec_shell calls the normaliser', /case 'exec_shell': \{\s*\n\s*let timeout = normalizeShellTimeoutMs\(args, SHELL_TIMEOUT_DEFAULT_MS\)/.test(src));
ok('schema advertises the 300000 ceiling', /timeout_ms: \{ type: 'number', description: 'Optional timeout in milliseconds \(default 60000, max 300000\)/.test(src));

const mDir = src.match(/const startsWithSearch = (\/[^\n]*?\/i)\.test\(command\);/);
ok('search-cap guard is present', !!mDir);
if (mDir) {
  const re = new Function(`return ${mDir[1]};`)();
  ok('bare recursive grep is capped', re.test('grep -r foo /home'));
  ok('bare find is capped', re.test('find / -name x'));
  ok('sudo grep is capped', re.test('sudo grep -r foo .'));
  ok('pipeline grep is NOT capped (pm2 logs | grep)', !re.test('pm2 logs --nostream | grep -i error'));
  ok('git --grep is NOT capped', !re.test('git log --grep=fix'));
  ok('npm ls path is NOT capped', !re.test('npm ls --prefix /home/ghost'));
  ok('build && grep is NOT capped', !re.test('npm run build && grep -i warn out.log'));
}

console.log('— cli: run_command honours the budget —');
const require = createRequire(import.meta.url);
const tools = require(path.join(ROOT, 'cli/tools.js'));
const cliSrc = fs.readFileSync(path.join(ROOT, 'cli/tools.js'), 'utf8');
ok('backstop scales with the budget', /budgetMs \+ 15000/.test(cliSrc));
ok('stdin is not inherited', /stdio: \['ignore', 'pipe', 'pipe'\]/.test(cliSrc));
ok('inner timeout has kill-after', /timeout -k 5 \$\{timeoutS\}/.test(cliSrc));

const t0 = Date.now();
const timedOut = await tools.cliExecuteTool('run_command', { command: 'sleep 10', timeout: 2 }, { cwd: ROOT });
const dt = Date.now() - t0;
ok('sleep 10 with a 2 s budget is killed near 2 s', dt < 6000 && /124|timed out/i.test(timedOut.output + timedOut.error), `took ${dt}ms`);
ok('…and it says it timed out', /timed out/i.test(timedOut.output) || /timed out/i.test(timedOut.error || ''), timedOut.output);

const t1 = Date.now();
const quick = await tools.cliExecuteTool('run_command', { command: 'echo hello', timeout: 60 }, { cwd: ROOT });
ok('a fast command still returns 0', quick.ok === true && /hello/.test(quick.output), `${Date.now() - t1}ms ${quick.output}`);

const t2 = Date.now();
const stdinCmd = await tools.cliExecuteTool('run_command', { command: 'read x; echo done:$?', timeout: 10 }, { cwd: ROOT });
const dt2 = Date.now() - t2;
ok('a stdin-reading command does not hang (gets EOF)', dt2 < 5000 && /done:/.test(stdinCmd.output), `took ${dt2}ms ${JSON.stringify(stdinCmd.output)}`);

console.log('— lane: claude-cli bash budget (2026-12-16) —');
const provSrc = src;
const envStart = provSrc.indexOf('function claudeCliEnv()');
const envBody = envStart > 0 ? provSrc.slice(envStart, provSrc.indexOf('\n}', envStart)) : '';
ok('claudeCliEnv sets BASH_DEFAULT_TIMEOUT_MS to 300000', /BASH_DEFAULT_TIMEOUT_MS:\s*'300000'/.test(envBody));
ok('claudeCliEnv sets BASH_MAX_TIMEOUT_MS to 600000 (the CLI ceiling)', /BASH_MAX_TIMEOUT_MS:\s*'600000'/.test(envBody));

console.log('— agent: its shell ceiling matches providers.exec_shell —');
const AGENT = path.join(ROOT, 'server/src/agent/index.js');
const agentSrc = fs.readFileSync(AGENT, 'utf8');
const capLine = agentSrc.split('\n').find((l) => l.includes('const HAKSTER_SHELL_MAX_TIMEOUT ='));
ok('agent clamps a shell command at 300 s by default', !!capLine && /\|\|\s*300\)\s*:\s*300;/.test(capLine));
ok('agent shell schema says max 300, matching the clamp', /timeout: \{ type: 'number', description: 'Timeout in seconds \(default 30, max 300/.test(agentSrc));
ok('the clamp is wired into the spawn timer, not just declared', /Math\.min\(timeout, HAKSTER_SHELL_MAX_TIMEOUT\) \* 1000/.test(agentSrc));

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks`);
process.exit(fail === 0 ? 0 : 1);
