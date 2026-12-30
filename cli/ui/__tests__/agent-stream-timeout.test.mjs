/* A turn is abandoned because the RUN IS GONE — not because the client got bored.
 *
 * Owner, 2026-12-01: "see why haksterai server dropping in cli while working".
 * Two independent limits were ending runs that were still producing output:
 * the server killed any run at 600 s of total duration, and the TUI aborted its
 * own fetch at a flat 300 s. Each one alone dropped a working session mid-turn.
 *
 * Owner, 2026-12-29: "cli says no output from server for 5 min run abandoned".
 * The 300 s silence window survived that first fix, and it was SHORTER than the
 * server's own idle rule (AGENT_IDLE_TIMEOUT_MS = 600 s). So the end that knew
 * least about the work was still the one ending it: a build, a long fetch or a
 * model that was thinking got cut at five minutes and blamed on the connection.
 *
 * The client half is pinned here:
 *   1. the silence window is the server's own 10 min, overridable, with the
 *      same 45 min ceiling above it — it can no longer preempt the server;
 *   2. when that window closes the client ASKS (GET /api/agent/run/status) and
 *      abandons only if the server says the run is gone. Alive-and-quiet means
 *      keep waiting; alive-and-talking means the stream broke, not the turn;
 *   3. the silence clock is measured from the last ARRIVED chunk, so a timer
 *      that fires after a blocked render cannot claim silence that never was;
 *   4. the abort that was not the operator's names the real cause instead of
 *      blaming the wire for every one of them.
 *
 * The server half is pinned by server/__smoke__/cli-killer-probe.mjs
 * (AGENT_IDLE_TIMEOUT_MS / AGENT_HARD_TIMEOUT_MS) and by the route test below.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(here, '..', '..', '..', ...p), 'utf8');

const SRC = 'cli/ui/src/hooks/useAgentStream.js';
const src = read(SRC);
const server = read('server/src/index.js');

const dispatchBody = () => {
  const start = src.indexOf('const dispatchOnce = async');
  assert.ok(start > 0, 'dispatchOnce not found');
  return src.slice(start, src.indexOf('/* Run one attempt', start));
};

test('the silence window matches the server 10 min, with the same 45 min ceiling', () => {
  // The server's number is the authority; read it rather than trusting a copy.
  const serverIdle = /const AGENT_IDLE_TIMEOUT_MS = (\d+);/.exec(server);
  assert.ok(serverIdle, 'AGENT_IDLE_TIMEOUT_MS not found in server/src/index.js');
  const serverIdleMs = Number(serverIdle[1]);

  const clientIdle = /const DEFAULT_TIMEOUT_MS = Math\.max\(30000, Number\(process\.env\.HAKSTER_AGENT_TIMEOUT_MS\) \|\| (\d+)\);/.exec(src);
  assert.ok(clientIdle, 'the silence window is not HAKSTER_AGENT_TIMEOUT_MS behind a number');
  const clientIdleMs = Number(clientIdle[1]);

  assert.equal(
    clientIdleMs,
    serverIdleMs,
    `client abandons at ${clientIdleMs} ms but the server only calls a run dead at ${serverIdleMs} ms — the client would still preempt it`,
  );

  assert.match(
    src,
    /const HARD_TIMEOUT_MS = Math\.max\(\s*DEFAULT_TIMEOUT_MS,\s*Number\(process\.env\.HAKSTER_AGENT_HARD_TIMEOUT_MS\) \|\| 2700000,?\s*\);/,
    'the 45 min hard ceiling is missing',
  );
});

test('the silence clock restarts on real output, measured from real arrival', () => {
  const body = dispatchBody();

  // A timestamp of the last arrived chunk, not the age of a scheduled callback.
  assert.match(body, /let lastChunkAt = Date\.now\(\);/, 'the clock is not an arrival timestamp');
  assert.match(body, /const bumpIdle = \(\) => \{\s*lastChunkAt = Date\.now\(\);\s*armIdle\(\);\s*\};/, 'bumpIdle does not record arrival and re-arm');

  // …and it must be bumped for the chunk that CARRIED output. The server writes
  // `:heartbeat` comments every 5 s; bumping on those (which is what the old
  // "any chunk that arrives" rule did) means the watchdog can never fire against
  // a live server, so a wedged run sat at "thinking" until the operator typed
  // (owner, 2026-12-30: "fix the stall").
  const readAt = body.indexOf('await reader.read()');
  assert.ok(readAt > 0, 'the reader loop is missing');
  const loopEnd = body.indexOf('if (ctx.sawError)', readAt);
  assert.ok(loopEnd > readAt, 'the reader loop has no end marker');
  const chunkLoop = body.slice(readAt, loopEnd);
  assert.match(chunkLoop, /sawData = true;/, 'a parsed data frame is not recorded as output');
  assert.match(
    chunkLoop,
    /if \(sawData \|\| buffer\.includes\('data:'\)\) bumpIdle\(\);/,
    'the clock is not bumped on output — either it never bumps, or it bumps on keep-alive comments too',
  );
  assert.ok(
    !/if \(done\) break;\s*bumpIdle\(\);/.test(chunkLoop),
    'the clock is bumped on raw chunk arrival, so a heartbeat-only run can never time out',
  );

  // A timer that fires late (blocked render) must re-arm, not abort.
  assert.match(
    body,
    /if \(Date\.now\(\) - lastChunkAt < DEFAULT_TIMEOUT_MS - 1000\) \{ armIdle\(\); return; \}/,
    'a late-firing timer can still abort a stream that is arriving',
  );

  // The hard clock never resets.
  assert.match(body, /const hardTimer = setTimeout\(\(\) => \{/, 'the 45 min hard ceiling timer is missing');
  assert.match(body, /clearTimeout\(idleTimer\);/);
  assert.match(body, /clearTimeout\(hardTimer\);/);
});

test('the client asks the server before abandoning a quiet run', () => {
  const body = dispatchBody();

  // It must consult the run's liveness, by runId, with the CLI's own key.
  assert.match(
    body,
    /fetch\(`\$\{api\}\/api\/agent\/run\/status\?runId=\$\{encodeURIComponent\(runId\)\}`/,
    'the silence expiry does not ask /api/agent/run/status which run it is watching',
  );

  // Alive and the server is quiet too: keep waiting, do not abort. The block
  // runs to the next branch (`if (status) {`) rather than a fixed byte count,
  // so adding an explanation line cannot silently truncate the assertions.
  const alive = body.indexOf('if (status && status.alive) {');
  assert.ok(alive > 0, 'an alive answer is not handled');
  const aliveEnd = body.indexOf('if (status) {', alive);
  assert.ok(aliveEnd > alive, 'the alive branch has no end');
  const aliveBlock = body.slice(alive, aliveEnd);
  assert.match(aliveBlock, /armIdle\(\);/, 'an alive run is not given another window');
  assert.ok(
    !/controller\.abort\(\);/.test(aliveBlock.slice(aliveBlock.indexOf('pushActivity'))),
    'the client aborts after confirming the run is alive',
  );

  // The only abort in the alive branch is the broken-stream case…
  assert.match(
    aliveBlock,
    /status\.silentMs != null && status\.silentMs < 30000/,
    'a server that is talking into a dead stream is not detected',
  );
  // …and a run the server no longer has is abandoned, with a truthful reason.
  assert.match(body, /if \(status\) \{\s*abandonReason = 'the server no longer has this run/, 'a missing run is not reported as a missing run');
});

test('a run abandoned for silence says what actually happened', () => {
  const body = dispatchBody();
  assert.match(
    body,
    /abandonReason \|\| `no output from the server for \$\{silentMinutes\(\)\} min — run abandoned`/,
    'the abort message no longer names silence, or ignores a more specific cause',
  );
  assert.match(src, /const silentMinutes = \(\) => Math\.max\(1, Math\.round\(\(Date\.now\(\) - lastChunkAt\) \/ 60000\)\);/);
});

test('a server that answers but cannot report liveness is never read as a dead run', () => {
  const body = dispatchBody();

  // An HTTP answer is proof the process is up, so it is tracked separately from
  // a verdict: a 404 (build without the route) or a 401 is not "run gone".
  assert.match(body, /let answered = false;/, 'the probe does not record that the server answered at all');
  assert.match(body, /answered = true;\s*status = r\.ok \? await r\.json\(\)\.catch\(\(\) => null\) : null;/,
    'an HTTP answer is collapsed into a null verdict, so an old build reads as a dead run');

  // Answered-without-a-verdict keeps the turn alive and says so exactly once.
  const keep = body.indexOf('if (answered) {');
  assert.ok(keep > 0, 'the answer-without-verdict case is not handled');
  const keepBlock = body.slice(keep, keep + 620);
  assert.match(keepBlock, /if \(!notedUnknown\) \{/, 'the notice would repeat on every window');
  assert.match(keepBlock, /armIdle\(\);/, 'an older server is not given another silence window');
  assert.ok(!/controller\.abort\(\);/.test(keepBlock), 'the client abandons a run whose server is demonstrably alive');

  // No answer at all is the one case that is about the wire, and it says so.
  assert.match(body, /abandonReason = `cannot reach \$\{api\} — run abandoned after \$\{silentMinutes\(\)\} min without output`;/,
    'an unreachable server is not distinguished from a quiet one');
});

test('the server answers liveness for the run owner only', () => {
  assert.match(server, /app\.get\('\/api\/agent\/run\/status', requireSignedIn,/, 'the liveness route is missing or unauthenticated');
  const route = server.slice(server.indexOf("app.get('/api/agent/run/status'"));
  const head = route.slice(0, route.indexOf('app.post('));
  assert.match(head, /const own = agentRunKills\.get\(runId\);/, 'the route does not look the run up by id');
  assert.match(head, /if \(!own \|\| \(own\.userId && String\(own\.userId\) !== me\)\) \{\s*return res\.json\(\{ ok: true, alive: false \}\);/,
    'another account\'s run is not refused');
  // A heartbeat is socket liveness, not progress: it must not count as output.
  assert.match(server, /typeof chunk === 'string' && chunk\.startsWith\(':heartbeat'\)/,
    'heartbeats would be counted as real output, making every run look busy');
});

test('a silence end is amber, not red, and the turn is resent instead of retyped', () => {
  // Owner, 2026-12-29: "not freezes just the no outputs shows in red".
  const body = dispatchBody();
  const srcAll = src;

  // The abort that was not the operator's is flagged as a soft end…
  assert.match(body, /soft: !userAbortRef\.current,/, 'a client-side silence end is not distinguished from a failure');

  // …and the ladder renders it as a warning, never as an error state.
  const soft = srcAll.indexOf('if (res.soft) {');
  assert.ok(soft > 0, 'the ladder does not handle a soft end');
  const softBlock = srcAll.slice(soft, srcAll.indexOf('if (!spoke) drop(assistantId);', soft));
  assert.match(softBlock, /setError\(null\);/, 'a silence end still paints the error state');
  assert.match(softBlock, /setStatusBoth\('idle'\)/, 'a silence end does not return the row to idle');
  assert.match(softBlock, /tone: 'warn'/, 'a silence end is not amber');
  assert.ok(!/tone: 'error'/.test(softBlock), 'a silence end is still red');
  assert.ok(!/setStatusBoth\('error'\)/.test(softBlock), 'a silence end still sets the error state');

  // A turn that produced nothing is resent once, so nothing has to be retyped.
  assert.match(softBlock, /if \(!spoke && !res\.produced && resumed < 1\)/, 'a turn that died with no output is not resent');
  assert.match(softBlock, /i -= 1; \/\/ retry this same target/, 'the resend does not retry the same target');
  assert.match(srcAll, /let resumed = 0;/, 'the resend is unbounded');

  // A confirmed-alive wait says so in the transcript, once.
  assert.match(body, /if \(!notedWaiting\) \{/, 'the confirmed-alive wait is silent in the transcript');
  assert.match(body, /still working — \$\{silentMinutes\(\)\} min without output, and the server confirms the run is alive/,
    'the confirmed-alive notice does not explain the wait');
});

test('an abandoned run is stopped on the server, not just dropped by the client', () => {
  const body = dispatchBody();

  // Owner, 2026-12-29: "when the no output show it stalls til i type again".
  // Closing our socket leaves the run alive on the server: it keeps streaming
  // into a reply nobody reads and holds the session's lane, so the next message
  // waits behind work that was already given up on. esc stops a run by name;
  // a timeout must do the same or the client leaves a zombie behind.
  assert.match(body, /const stopRunOnServer = \(\) => \{/, 'the abandon path cannot stop the run it gave up on');
  assert.match(body, /fetch\(`\$\{api\}\/api\/agent\/kill`/, 'the abandon path does not POST /api/agent/kill');
  assert.match(body, /body: JSON\.stringify\(\{ runId \}\)/, 'the stop does not name the run, so it could stop another one');

  // Exactly once per dispatch, and only after the stop has been asked for.
  assert.match(body, /let stopSent = false;/, 'the stop is not guarded against running twice');
  const aborts = [...body.matchAll(/controller\.abort\(\);/g)].length;
  const stops = [...body.matchAll(/stopRunOnServer\(\);/g)].length;
  assert.ok(aborts > 0, 'no abort sites found');
  assert.equal(stops, aborts, `every abort must stop the run server-side (${aborts} aborts, ${stops} stops)`);
  assert.ok(
    body.indexOf('stopRunOnServer();') < body.indexOf('controller.abort();'),
    'the socket is closed before the server is told to stop the run',
  );
});

test('every lane that can go quiet feeds the same heartbeat to every front end', () => {
  // A long command must never leave the operator staring at a dead card, and
  // there are two independent lanes that emit the heartbeat:
  //   • the claude-cli child runs its own tools and emits `tool_nudge`
  //     (server/src/index.js, armToolNudges);
  //   • the in-process provider loop runs exec_shell and emits `shell_nudge`
  //     (providers.js → onToolStream → server/src/index.js).
  // Both must be emitted by the server AND rendered by all three CLI front
  // ends, or a build on one provider path reads as frozen while the other path
  // is visibly working (owner, 2026-12-29: "still timed out our cli").
  const serverSrc = read('server/src/index.js');
  const providers = read('server/src/providers.js');
  const hook = read('cli/ui/src/hooks/useAgentStream.js');
  const tui = read('cli/ui-fb.mjs');
  const legacyCli = read('cli/index.js');

  // Server emits both heartbeats.
  assert.match(serverSrc, /type: 'tool_nudge'/, 'the claude-cli lane no longer emits tool_nudge');
  assert.match(serverSrc, /type: ev\.type,[\s\S]*?shell_nudge/, 'the in-process lane does not forward shell_nudge');
  assert.match(providers, /type: 'shell_nudge'/, 'exec_shell no longer emits shell_nudge');

  // Every front end renders both.
  for (const [name, text] of [['useAgentStream.js', hook], ['ui-fb.mjs', tui], ['cli/index.js', legacyCli]]) {
    assert.match(text, /tool_nudge/, `${name} does not render tool_nudge`);
    assert.match(text, /shell_nudge/, `${name} does not render shell_nudge`);
  }
});
