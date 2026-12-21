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

ok('no args → 180 s default (was 60 s, was 15 s)', normalizeShellTimeoutMs({}) === 180000, String(normalizeShellTimeoutMs({})));
ok('timeout_ms 300000 honoured', normalizeShellTimeoutMs({ timeout_ms: 300000 }) === 300000);
ok('bare timeout:300 read as SECONDS → 300 s (was ignored → 15 s)', normalizeShellTimeoutMs({ timeout: 300 }) === 300000, String(normalizeShellTimeoutMs({ timeout: 300 })));
ok('timeout: 45000 read as ms', normalizeShellTimeoutMs({ timeout: 45000 }) === 45000);
ok('timeout_s: 120 → 120 s', normalizeShellTimeoutMs({ timeout_s: 120 }) === 120000);
ok('absent → fallback', normalizeShellTimeoutMs({ command: 'ls' }, 60000) === 60000);
ok('garbage → fallback', normalizeShellTimeoutMs({ timeout_ms: 'abc' }) === 180000);
ok('over max clamps to 1800 s (was 300 s)', normalizeShellTimeoutMs({ timeout_ms: 3600000 }) === 1800000);
ok('timeout_ms: 5 is 5 ms, floored to 1 s', normalizeShellTimeoutMs({ timeout_ms: 5 }) === 1000, String(normalizeShellTimeoutMs({ timeout_ms: 5 })));
ok('bare timeout: 5 is 5 SECONDS', normalizeShellTimeoutMs({ timeout: 5 }) === 5000, String(normalizeShellTimeoutMs({ timeout: 5 })));

console.log('— a budget that runs out releases the work, it does not kill it —');
ok('providers releases the job into the background registry', /function releaseShellJob\(\{ child, command, cwd, timeout, stdout, stderr \}\)/.test(src));
ok('the released job gets a real log file the model can tail', /released to background after \$\{timeout\}ms/.test(src));
const execBlockStart = src.indexOf("case 'exec_shell': {");
const execBlockEnd = src.indexOf("case 'list_skills': {", execBlockStart);
const execBlock = execBlockStart > 0 && execBlockEnd > execBlockStart ? src.slice(execBlockStart, execBlockEnd) : '';
ok('exec_shell never signals a command whose budget ran out', execBlock.length > 0 && !/killGroup\('SIG(TERM|KILL)'\)/.test(execBlock));
ok('exec_shell has both spawn paths wired to the release', (execBlock.match(/releaseShellJob\(/g) || []).length >= 2);
ok('the model is told the command is still running and where its log is', /Command still running after \$\{timeout\}ms — released to background job/.test(src));
ok('an over-loud command is drained, not signalled', /if \(totalBytes > MAX_BYTES\) return;\s*\/\/ drain, never signal a loud command/.test(src));

console.log('— server: exec_shell wiring —');
ok('the 15 s default is gone', !/args\.timeout_ms \|\| 15000/.test(src));
ok('the 120 s cap is gone from exec_shell', !/Math\.min\(Math\.max\(requestedTimeout, 1000\), 120000\)/.test(src));
ok('exec_shell calls the normaliser', /case 'exec_shell': \{\s*\n\s*let timeout = normalizeShellTimeoutMs\(args, SHELL_TIMEOUT_DEFAULT_MS\)/.test(src));
ok('claude-cli bash default is the lane ceiling, not 5 min', /BASH_DEFAULT_TIMEOUT_MS: '600000'/.test(src));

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
// Superseded 2026-12-21 by release-not-kill: the backstop now fires AT the
// caller's budget and hands the job over instead of signalling it.
ok('backstop fires at the budget (no +15 s grace before signalling)', /}, budgetMs\)/.test(cliSrc) && !/budgetMs \+ 15000/.test(cliSrc));
ok('stdin is not inherited', /stdio: \['ignore', 'pipe', 'pipe'\]/.test(cliSrc));
ok('no inner `timeout -k` wrapper kills the command', !/timeout -k 5 \$\{timeoutS\}/.test(cliSrc));
ok('an over-budget command is released to a job log, not killed',
   /released to background job/.test(cliSrc) && /Nothing was killed/.test(cliSrc));

const t0 = Date.now();
const timedOut = await tools.cliExecuteTool('run_command', { command: 'sleep 10', timeout: 2 }, { cwd: ROOT });
const dt = Date.now() - t0;
// The contract changed (owner, 2026-12-21: "bash tools keep abandoning work"):
// the caller is answered at its budget, and the command KEEPS RUNNING.
ok('sleep 10 with a 2 s budget answers near 2 s', dt < 6000, `took ${dt}ms`);
ok('…and the answer is a release, not a timeout', /released to background job/i.test(timedOut.output), timedOut.output);
ok('…naming a log the caller can poll', /Poll it: tail -n 60 /.test(timedOut.output), timedOut.output);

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
ok('claudeCliEnv sets BASH_DEFAULT_TIMEOUT_MS to 600000', /BASH_DEFAULT_TIMEOUT_MS:\s*'600000'/.test(envBody));
ok('claudeCliEnv sets BASH_MAX_TIMEOUT_MS to 600000 (the CLI ceiling)', /BASH_MAX_TIMEOUT_MS:\s*'600000'/.test(envBody));

console.log('— agent: its shell ceiling matches providers.exec_shell —');
const AGENT = path.join(ROOT, 'server/src/agent/index.js');
const agentSrc = fs.readFileSync(AGENT, 'utf8');
const capLine = agentSrc.split('\n').find((l) => l.includes('const HAKSTER_SHELL_MAX_TIMEOUT ='));
ok('agent clamps a shell command at 1800 s by default', !!capLine && /\|\|\s*1800\)\s*:\s*1800;/.test(capLine));
ok('agent shell schema says default 300 / max 1800, matching the clamp', /timeout: \{ type: 'number', description: 'Budget in seconds \(default 300, max 1800/.test(agentSrc));
ok('the clamp is wired into the spawn timer, not just declared', /Math\.min\(timeout, HAKSTER_SHELL_MAX_TIMEOUT\) \* 1000/.test(agentSrc));

console.log('— curl acceleration (2026-12-16: faster agent, nothing broken) —');
const curlLib = require(path.join(ROOT, 'cli/src/curl-harden'));
const acc = curlLib.accelerateCurl;
const plain = acc('curl http://127.0.0.1:3580/api/version', 60000);
ok('a bare GET gets --compressed', /--compressed/.test(plain));
ok('…and a 10 s connect timeout', /--connect-timeout 10/.test(plain));
ok('…and the caller budget as --max-time', /--max-time 60/.test(plain));
ok('…and -sS instead of a progress meter', /\s-sS\s/.test(plain));
ok('…and a retry on a bodyless request', /--retry 2 --retry-connrefused/.test(plain));
ok('it never imposes -f or -L', !/\s-f\b|--fail\b|\s-L\b/.test(plain.replace('--fail-with-body','')));

const alreadySilent = acc('curl -s localhost:1/x', 5000);
ok('an existing -s is respected (no duplicate -sS)', !/-sS/.test(alreadySilent), alreadySilent);
const write = acc('curl -X POST -d a=1 http://x/y', 5000);
ok('a request with a body is never retried', !/--retry/.test(write), write);
const form = acc('curl -F f=@a http://x/y', 5000);
ok('a multipart upload is never retried', !/--retry/.test(form), form);
const quoted = acc('echo "curl -s is fast"', 5000);
ok('a quoted curl word is untouched', quoted === 'echo "curl -s is fast"', quoted);
const help = acc('curl --help', 5000);
ok('--help is untouched', help === 'curl --help', help);
const set = acc('curl --compressed --max-time 5 --retry 1 http://x', 5000);
ok('flags already set are not duplicated', (set.match(/--compressed/g) || []).length === 1 && (set.match(/--max-time/g) || []).length === 1 && (set.match(/--retry /g) || []).length === 1, set);
const piped = acc('pm2 logs x 2>&1 | curl http://y', 5000);
ok('a curl after a pipe is hardened too', /--compressed/.test(piped), piped);
const refused = acc('curl --retry-connrefused http://x', 5000);
ok('--retry-connrefused alone still gets a retry count', /--retry 2/.test(refused) && (refused.match(/--retry-connrefused/g) || []).length === 1, refused);

console.log('— curl acceleration is wired into every exec path —');
ok('providers.js exec_shell applies it', /accelerateCurl\(command, timeout\)/.test(src));
ok('providers.js loads it defensively', /require\('\.\.\/\.\.\/cli\/src\/curl-harden'\)/.test(src));
ok('agent shell() applies it', /accelerateCurl\(finalCmd, timeout \* 1000\)/.test(agentSrc));
ok('agent loads it from the repo root', /require\('\.\.\/\.\.\/\.\.\/cli\/src\/curl-harden'\)/.test(agentSrc));
ok('cli/tools.js run_command applies it', /accelerateCurl\(rawCommand, timeoutMs\)/.test(cliSrc));

const live = await tools.cliExecuteTool('run_command', { command: 'curl http://127.0.0.1:3580/api/version', timeout: 20 }, { cwd: ROOT });
ok('a real hardened curl still answers (flags did not break it)', live.ok === true && /\{|build|version/i.test(live.output), JSON.stringify(live.output).slice(0, 200));

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks`);
process.exit(fail === 0 ? 0 : 1);
