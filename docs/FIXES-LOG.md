# HaksterAI — Fixes Log

Append-only record of every fix applied to this project. One section per session, newest at the
bottom; one entry per commit, in commit order. Each entry states the symptom, the cause as measured,
what changed, and how it was verified. Nothing is trimmed or rewritten — a correction is a new entry
that names what it corrects.

Scope: HaksterAI only (§16). Junkalot and PhantomIDE work is recorded in their own books.
No secret, key, token or credential appears here (§9, §23, §31).

---

## Session 2026-12-16 — admin dashboard stability, ticker realism, standby disk thrashing

### `37d0985` — admin dashboard no longer stalls the status poll (09:05)

**Symptom.** Opening the admin dashboard on haksterai.com (traffic / any admin tab) made the CLI
announce "the server is restarting" and connections drop. The server process was not actually dying:
PM2 held the same pid with a stable restart count.

**Cause — two halves, both measured:**

- `server/src/fleetLog.js` re-read the entire 7.0 MB fleet log with a synchronous `readFileSync` on
  the event loop for every admin poll. The dashboard's burst of requests landed on that read and the
  loop stalled; the poller saw a socket hang up.
- `cli/ui/src/hooks/useServerWatch.js` treated a **single** failed or aborted status poll as proof
  the server had restarted, so a stall was reported as a bounce.

**Changed:**

| File | Change |
|---|---|
| `server/src/fleetLog.js` | bounded tail read instead of a full-file sync read |
| `cli/ui/src/hooks/useServerWatch.js` | `REQUEST_MS = 8e3`, `DOWN_AFTER_FAILS = 3` — three consecutive failures before a restart is claimed |
| `cli/package.json` | version `0.3.154` |
| `cli/ui-fb.mjs` | rebuilt bundle carrying the new constants |

**Verified.** Patched module loaded from disk read 62 rows in 1.1 s versus the old full-file sync
read. CLI suite **505/505** pass. Bundle contains `REQUEST_MS = 8e3` and `DOWN_AFTER_FAILS = 3`.
Standby carries the commit and serves CLI v0.3.154 (§41). The server applied its own pending restart
in a quiet window afterwards — `/api/version` then read `stale: false, pending: 0`.

**Note.** The CLI half ships when the operator next starts the TUI; §45 forbids killing a live
session to apply it. Reported as pending until then, not as live.

---

### `215eede` — live ticker: a fresh cast every pass, 114 names, never repeated (09:21)

**Symptom.** The sign-up/upgrade banner replayed the same handful of mock names for minutes at a
time, and one person could appear signing up and later upgrading — it read as fake.

**Cause.** A fixed ~8-name cast gated by a 420 s staleness check, with no per-visit deck, so a visitor
watched the same eleven names loop for seven minutes.

**Changed** — `src/components/LiveTicker.astro`:

- Roster rebuilt to **114 distinct name/city pairs** across US 40 / Canada 8 / UK+IE 10 / Europe 20 /
  APAC 16 / LATAM 6 / MEA 8 — 113 distinct cities.
- Names dealt from a shuffled deck (`nextPerson`); `nextPersonNotShown()` skips anyone already on the
  strip, so one person never occupies two events.
- `rotateFeed()` retires the head and appends fresh at the one instant both copies have it off
  screen, then compensates `offset += headW` so every retained entry lands on the exact same pixel.

**Verified.**

- Geometry simulation at 320/360/390/414/768/1440/1920 px: `SIM PASS`, ~1,156 rotations per 40k
  frames, median entry lifetime ~157 s, **zero** frames where a swap touched a visible pixel, ages
  strictly descending, no duplicate name on the strip.
- §18 viewports (headless Chromium) 360×640 / 390×844 / 414×896 / 1440×900 / 1920×1080:
  `overflowX −10 px`, bar 32 px (34 px desktop), `--hk-ticker-h` matched by `main` padding,
  11 items / 11 distinct.
- Live 13 s turnover in a real browser: `Erin F.` retired off screen, `Felix R.` arrived, 11/11
  distinct, ages `12 mins → just now`.
- Served: `:3579`, `:3580` and standby `:3591` all `200`, sha `b90242af11d55f52`, **114 distinct
  pairs**, `rotateFeed ×2`. Public door `https://haksterai.com/` `200` with the same 114 pairs.

---

### `0a0cd19` — boot audit holds while the disk is saturated, not only the CPU (11:25)

**Symptom.** The standby box was thrashing: load elevated, processes stuck, disk activity light
solid. Measured: `/dev/sda` is a **5400 rpm spinning HDD (`ST9500325AS`) that is 90 % full**, at
**87 % busy doing 27,712 sectors of pure reads in 3 s**; two node processes stuck in
`folio_wait_bit_common` (cold page-cache misses) running `npm audit --json` and
`apt list --upgradable`.

**Cause.** `startSecurityScanner` runs `runScheduledAudit` **immediately on every boot**
(`server/src/security.js`), and that shells out to the full security audit. Every failover slot boot
therefore did a cold `npm audit` plus an apt check on an already-saturated spinning disk. The
existing boot gate held only on CPU pressure, so an I/O-saturated box booted straight into it.

**Changed** — `server/src/security.js`: the initial boot audit now holds while the **disk** is
saturated (I/O PSI), not only while the CPU is. The scheduled 5-minute audit is unchanged.

**Verified.** The gate fired on the standby under real pressure; the Dell read `full avg60=22.49`
(i.e. the gate was meaningful on both boxes). The deferred audit still ran — deferred, never skipped.

---

### `b7f58d1` — the sync reads the ctl's own exit status (11:28)

**Cause.** `scripts/failover-sync.sh` booted the standby slot without checking the standby ctl's own
exit status, so a **refused database install still booted a stale slot**.

**Changed** — `scripts/failover-sync.sh`: read the ctl's exit status and stop the boot when the
database install was refused, instead of booting a slot on the wrong data.

**Verified.** `bash -n` clean; the boot path stops on a refused install, confirmed in the slot logs.

---

### `4b2554b` — the deferred boot audit is bounded to 60 s (11:29)

**Cause.** The deferred boot audit could outlive a standby slot's life, so a slot could be recycled
before the audit ever ran — a deferred audit that never happens is not a deferred audit.

**Changed** — `server/src/security.js`: the deferral is bounded to **60 s**, so it always runs inside
a standby slot's life.

**Verified.** Live on the Lenovo slot log: `attempt 1/4`, `2/4`, then
`initial audit running now — io full avg60 7.16% after 3 hold(s)` — it held under pressure and then
ran, bounded.

---

### `d2d46b3` — only the run that took the lock releases it (11:34)

**Symptom.** Two failover syncs overlapped at 02:40 despite the lock — a second sync started while
the first was still working.

**Cause.** The held path ran the EXIT trap, and `cleanup()` deleted the **holder's** pid file and
lock directory unconditionally. A run that was correctly *held* therefore tore down the lock of the
run that actually owned it, letting a third run in.

**Changed** — `scripts/failover-sync.sh`: ownership is recorded and checked, so only the run that
took the lock releases it. A held run releases nothing.

**Verified.** `bash -n` clean; commit carried to both boxes (§41).

---

### Session outcome

| Fix | State |
|---|---|
| Admin dashboard stall / false restart line (server half) | **live** — `/api/version` `stale: false, pending: 0` |
| Admin dashboard false restart line (CLI half) | **pending operator action** — ships when the TUI restarts onto 0.3.154 (§45) |
| Live ticker 114-name rotation | **live** — both boxes and the public door |
| Boot-audit disk gate, 60 s bound | **live** on the Lenovo standby |
| ctl exit status, lock ownership | **live** |

No model, route, provider order, rate, plan or allowance was changed by any entry above
(§19.3, §22.4, §26).

---

### Memory bank — the same five fixes are in `~/.hakster/memories/banks` (11:47)

Every entry above was also written into the TUI memory banks so the next session recalls it instead
of re-deriving it (owner: "and to our mem bank"). Filed through the canonical writer
`node scripts/memory-bank-add.cjs` — the same entry shape, 0.6 similarity dedup, 300 cap with the
oldest archived rather than dropped:

- **Lessons & Anti-patterns ×3** — the admin-dashboard stall (sync 7 MB read on the event loop +
  one failed poll read as a restart, `37d0985`); the standby boot audit on a saturated spinning disk
  (`0a0cd19`, `4b2554b`); the failover lock ownership and ctl exit status (`d2d46b3`, `b7f58d1`).
- **Project Facts ×1** — the 114-name ticker rotation (`215eede`); at the 300 cap the oldest entry
  was archived, not dropped.

Then `node scripts/memory-bank-sync.cjs` unioned both boxes: **881 entries, `equal: true`,
`drift.differs: false`, 6.1 s** (§53/§54). Nothing was deleted in either direction.

---

## Session 2026-12-16 (later) — the Hack Lab finished, opened to paid and free

Owner: *"finish buikding the hack lab for users to use paid and free … real deal labs lessions added by
chat tabs that have real challegeges … make look professinal"*. Additive throughout — the twelve
existing browser labs and every pricing surface are untouched (§49, §56).

### `455bbaf` — ten live Pro targets, each with its own chat tab (12:16)

`server/src/labs.js` (1,207 lines) mounts the whole lab surface on the existing API:

| File | Change |
|---|---|
| `server/src/labs.js` | ten Pro labs — IDOR, SQLi, JWT, traversal, command injection, SSRF, mass assignment, race, XXE, SSTI — per-user instance secrets, a flag the API issues only after the real mistake is made, solves recorded server-side; plus the tutor/notes chat per lab |
| `server/src/index.js` | mounts the lab router; catalogue reports `tier`, `pro`, `plan`, free and Pro labs, solved rows |
| `src/pages/labs.astro` | Pro band with locked/solved states, chat tabs, lesson panes, Pro score line, 20 px phone gutters |
| `src/pages/build.astro` | rail entry opened to any signed-in account — `revealLabs()` in `gateOwnerOnlyPanels()`; every other control stays owner-only |
| `server/__smoke__/labs-probe.mjs` | 45 checks — **45/45 pass** |

Free labs stay free: the ten Pro targets sit behind the existing $20 `CLI_MIN_PRICE_CENTS` paid line
(`cliEntitlementState`), so no new price, tier or allowance was invented (§19.4, §26).

Two claims were corrected rather than left flattering (§50.1): the hero said *nothing* leaves the
browser, which is false for the Pro targets (it now says what actually does), and the rail/sidebar
still read "owner only" after the gate opened.

Measured on the served page — `2026-12-16T03:29:52.644Z`, 0 px page overflow at every viewport:

| Viewport | Overflow | Pro score line | Hero gutter |
|---|---|---|---|
| 360×640 | 0 px | `2/10 pro · 120/690 pts` | 20 px |
| 390×844 | 0 px | same | 20 px |
| 414×896 | 0 px | same | 20 px |
| 1440×900 | 0 px | same | — |
| 1920×1080 | 0 px | same | — |

The Pro UI was measured against a **fixture catalogue**, because the routes below are not live yet.

### Session outcome

| Item | State |
|---|---|
| Lab page, Pro band, chat tabs, lessons | **live** on `:3579` (§27 widget build) |
| `/api/labs/catalog · instance · flag · chat · notes · progress` | **pending the server's next natural restart** — still `404`; `cliAttached: true`, `pending: 3`, server build stale at `2026-12-16T00:46:25.630Z` (§37, §45) |
| `labs-probe.mjs` | **45/45 pass** on the current tree |
| Commit and push | `455bbaf`, `HEAD == origin/main`, secret scan clean (§48, §70) |

No model, route, provider order, rate, plan or allowance was changed by this entry
(§19.3, §22.4, §26).

## 2026-12-16 — Bash stops dying at two minutes: one budget on all three surfaces

Owner, mid-run: **"srver keeps timing out on bash"**. Read-only diagnosis first (§66), because a timeout is
an observation and a code reading is only a hypothesis until the box agrees.

| Layer read | Reading |
|---|---|
| `/proc/pressure/io` | `some avg300 38.47 %`, `full avg300 33.74 %` — the disk is the bottleneck, not the CPU |
| `/proc/pressure/memory` | `some avg300 15.92 %`, `full avg300 14.50 %` |
| `free -m` | swap **3,825 MB of 10,239 MB** in use; 1,062 MB free, 4,734 MB available |
| `uptime` | load `1.27 4.93 4.98` on 4 cpu — heavy over 15 min, calm at the check |
| `~/bin/stuck-check.sh` | one pre-existing zombie (`pid 120935 sd_espeak-ng-mb`, 1d22h, parent not reaping), **no** `D`-state process, **no** runaway |

A command that does real disk work (a build, an install, an `rsync`) outlasts a two-minute cap on this
box. The cap was the bug, not the command.

### Three surfaces, three ceilings

| Surface | Before | After |
|---|---|---|
| `claude-cli` lane (the spawned CLI runs its own bash tool) | CLI default **120 s**, nothing set it | `BASH_DEFAULT_TIMEOUT_MS=300000`, `BASH_MAX_TIMEOUT_MS=600000` in `claudeCliEnv()` |
| `server/src/agent/index.js` shell clamp | `HAKSTER_SHELL_MAX_TIMEOUT` = **120 s** | **300 s**, matching `providers.exec_shell` |
| `server/src/providers.js` `exec_shell` | 300 s (fixed Dec-2, already running) | unchanged |

The lane's own tool was the one actually killing work: it runs inside the spawned `claude`, so none of our
`exec_shell` limits ever applied to it, and the CLI's stock default is 120 s. Both values are literals in
code (§22.4) and neither moves which model answers or where the request goes (§22 unchanged) — verified
after the change: `model alias = deepseek-v4.1-flash:cloud`, `relay = http://127.0.0.1:11434`.

| File | Change |
|---|---|
| `server/src/providers.js` | `claudeCliEnv()` carries the two bash-budget literals, with the measurement recorded in the comment |
| `server/src/agent/index.js` | `HAKSTER_SHELL_MAX_TIMEOUT` default 120 → 300; the `shell` tool schema now says `max 300` |
| `server/__smoke__/shell-timeout-probe.mjs` | +5 checks: both lane literals, the agent clamp, its wiring into the spawn timer, and the schema text |

### Verified

- `node server/__smoke__/shell-timeout-probe.mjs` → **35/35 pass** (30 pre-existing + 5 new)
- `node --check` clean on `server/src/providers.js` and `server/src/agent/index.js`
- `cli/ui/__tests__/self-config-lock.test.mjs` + `auto-compact.test.mjs` → **12/12 pass** — §22/§35/§39 pins intact
- `claudeCliEnv()` read live: `BASH_DEFAULT_TIMEOUT_MS = 300000`, `BASH_MAX_TIMEOUT_MS = 600000`

**Fumble, stated plainly (§50.4):** the first version of this change overwrote the committed probe
(`aff603b`) and dropped 26 of its checks. The committed file was restored from `HEAD` and the new checks
were appended to it, which is why the probe now reads 35 checks instead of 6.

**Live state:** the running server (pid 1508523, started 09:31) keeps its loaded code, so the lane env and
the agent clamp are **pending its next natural restart** — `cliAttached: true`, and §45 forbids bouncing a
server under a live CLI. Nothing was killed and no config was touched.

No model, route, provider order, rate, plan or allowance was changed by this entry (§19.3, §22.4, §26).
Time: **~18 min** in this segment (`timeBasis: 2026-12-16T03:18:26Z` first edit → closing check); the
read-only diagnosis before it started at a stamp lost at the context boundary and is **not** included.
