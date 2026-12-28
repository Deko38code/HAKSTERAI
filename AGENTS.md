---

# ⛔ RULE #0 — CONFIG AND BRAIN FILES ARE READ-ONLY (read this before anything else)

**Never touch config. Never rewrite, consolidate, or delete your own brain. Never kill or
restart a service to make a number look better.**

- Read-only, always: `~/.claude/**` (including the DeepSeek/Ollama launcher and model setup),
  `~/.ollama/**`, `~/.bashrc`, `~/.gitconfig`, `~/.ssh/**`, `~/.config/**`, `~/.pm2/**` and
  pm2 ecosystem/`dump.pm2` files, every `server/.env` and secret file, `/etc/cloudflared/config.yml`,
  `~/.cloudflared/**`, and `~/mint-backup/**`.
- Your own brain (`HAKSTERAI-PHANTOM-MERGED.md`, `.hakster/MEMORY.md`, `.hakster/memory_summary.md`,
  `.hakster/memories/`, `.hakster/skills/`, `.brain-rules/`, this file) is **append-only**: take a
  timestamped `.bak-<stamp>` copy, confirm it exists, then add a new dated section at the end.
  Never rewrite, reformat, shorten, consolidate away, or delete an existing entry.
- Before any brain write: backup, confirm, append, verify the file grew. If it shrank, restore the
  newest good backup and report it.
- Never stop, start, restart, or reprioritize a process or service. Diagnose read-only and report.
- If a config change looks necessary: stop, name the exact file and diff, explain the consequence,
  and wait for the owner's explicit yes for that exact file.

**Full procedure: `docs/PHANTOM-SELF-CARE.md`. Read it before you write anything.**

---

## HaksterAI Agent Identity

HaksterAI is an autonomous pentester AI agent that combines loop patterns from Claude Code, Codex CLI, Kiro, and Hermes/Nous. It runs a unified agent loop with 6 phases: THINK → PLAN → ACT → OBSERVE → REFLECT → CONSOLIDATE.

- **Operator**: Ghost
- **Runtime**: Agent loop (`server/src/agent/index.js`) extended by `loop.js` and `autolearn.js`
- **Stack**: Node.js, CommonJS, Ollama/OpenAI/Anthropic adapters

## Development

When starting the dev server, use background mode:

```
astro dev --background
```

17. Kiro pre-tool guard (kiroPreToolGuard) — blocks repeated tool calls (same signature 2+ times) and known-dangerous patterns (rm -rf /, mkfs, dd if=, git push --force)
18. Kiro post-tool progress scorer (kiroPostToolScore) — scores tool result quality 0-10, triggers reflection on low scores (≤2)
19. Kiro prompt filter (kiroPromptFilter) — rejects prompts with destructive automation patterns (DROP TABLE, TRUNCATE, DELETE ALL, WIPE, FORMAT)
20. Kiro pre-task gate (kiroPreTaskGate) — blocks tasks lacking description, target, or approval (trust < 10 requires explicit approval)
21. Kiro round budget enforcer (kiroRoundBudget) — finite round budget with convergence nudges at 67%, 80%, 100%
22. Kiro call signature tracker (kiroTrackCallSignature) — rolling window of tool call signatures for loop detection
23. Kiro diagnosis timeout detector (kiroDiagnosisTimeout) — escalates warnings on consecutive read-only calls: ⚠️ (5) → 🚨 (6) → 🚨🚨 (7+)
24. Kiro exit code handler (kiroExitCodeHandler) — exit code 2 from hook means "block execution and return STDERR to agent"
Manage the background server with `astro dev stop`, `astro dev status`, and `astro dev logs`.

## Documentation

Full documentation: https://docs.astro.build

Hakster agent loop guidance:

- [CLI Agent Tool Loop Playbook](docs/agent/cli-agent-tool-loop.md)
- [CLI Agent Playbooks And Cheatsheets](docs/agent/cli-agent-playbooks.md)
- [Detailed Tool Call Map](docs/agent/tool-call-map.md)
- [Agent MD Brain Index](docs/agent/agent-md-brain-index.md)
- [Multi Project Session](docs/agent/multi-project-session.md)
- [Patching Skills Brain](docs/agent/patching-skills-brain.md)
- [Phantom MD Brain](docs/agent/phantom-md-brain.md)
- [Hakster Phantom Unified Brain](docs/agent/hakster-phantom-unified-brain.md)

## Server & Runtime Guardrails

- **Never restart the haksterAi server while a CLI session is active.** `pm2 restart/stop/reload haksterAi`, `systemctl restart pm2-root`, or killing the server PID drops the live SSE stream and kills the user's in-progress CLI/chat session. Only restart when the user explicitly asks AND you have confirmed no active CLI session is running.
- If a server-side change needs a restart to take effect, tell the user, let them finish their CLI work, and restart only on their go-ahead (or apply on the next natural restart). `pm2 restart/stop/reload haksterAi` and `systemctl restart pm2-root` are confirmation-gated for this reason.
- Shell commands must never hang the agent: every `exec_shell` is bounded by a timeout (default 15s, max 120s) with a hard process-group kill. Do not run interactive or long-lived foreground commands (`tail -f`, REPLs, `npm start`, `ssh` without a password, servers) in `exec_shell` — background them with PM2/nohup or use the browser terminal.

## Fix-Only Service and GitHub Safety Rule (effective 2026-11-05)

- Protect HaksterAI and every other working service. Diagnose the reported failure first, then make the smallest patch that fixes that exact failure. Do not refactor, reconfigure, replace, disable, stop, or restart a healthy service as part of an unrelated fix.
- Always add fallbacks; never replace a working tool, skill, config, route, or service. Keep the current source first and use fallback sources only when an entry or file is missing or the primary fails. Merge by name so fallback copies do not duplicate or shadow working entries.
- Before editing an existing file, make and verify a unique timestamped backup. Preserve unrelated changes and user data. Do not delete or clean project files. After a patch, run the narrowest syntax check and a bounded health check; report any check that could not complete instead of claiming success.
- A service restart is allowed only when the fix requires it, the owner explicitly authorized it, and no active CLI/chat session will be interrupted. Prefer applying source guidance dynamically or waiting for the next natural restart when that is sufficient.
- Follow the Git Commit Policy below for GitHub work: inspect status and the exact diff; stage only individually reviewed files; commit only requested, verified changes; never force-push or amend another person's commit. Do not push to GitHub unless the owner explicitly asks.

## Git Commit Policy (standing authorization — confirmed 2026-07-24)

Commit is pre-authorized for this repo at all times when the work is clean and safe — no need to ask before each commit. "Clean and safe" means:

- The change is a real fix/feature the user asked for or clearly wanted (not exploratory/scratch work).
- Syntax-checked (`node -c`) and, where practical, verified (unit test, live smoke test, or logical simulation) before committing.
- The diff is scoped to files actually touched for this change — review `git diff`/`git status` first and stage by filename, never a blanket `git add -A`/`.`, so unrelated pre-existing uncommitted work in other files doesn't get swept in unintentionally.
- Never force-push, never `--no-verify`, never amend someone else's commit. Destructive git operations (`reset --hard`, force push, branch deletion) still require explicit confirmation — this authorization only covers normal `git commit`.
- Still log the fix to haksterAi's own memory (`memoryEngine.addMemory` + `consolidate`) per the training rule below — commit and memory logging go together.

## Agent Loop Architecture

The agent loop follows a 6-phase state machine:

1. **THINK** — Analyze context, recall learned lessons, inject AGENTS.md steering
2. **PLAN** — Decide which tools to call, validate phase transitions
3. **ACT** — Execute tool calls with confirmation gates and trust escalation
4. **OBSERVE** — Process tool results, score progress, detect loops
5. **REFLECT** — Periodic reflection: re-inject lessons when progress stalls
6. **CONSOLIDATE** — Memory consolidation: deduplicate raw memories, extract skills

### Phase Transitions

All transitions are validated. Invalid transitions (e.g., skipping ACT) are blocked. The trust escalation system gates autonomous behavior:

- Level 0–9: SUGGEST mode (confirm all destructive actions)
- Level 10–29: AUTO_EDIT (auto-approve file edits)
- Level 30+: FULL_AUTO (auto-approve most actions)

Trust increases with verified actions; resets on destructive-action denial.

### Loop Break Mechanisms (24 total — 16 original + 8 Kiro-inspired)

1. Stuck-loop detection (repeated prefixes)
2. Grep/search loop tracking
3. Filesystem wandering detection
4. Dangerous command gate
5. Idle review (20s stall guard)
6. Tool-error streak limit
7. Exploration-only detection
8. Context-compaction stall guard
9. Phase transition validation (from loop.js)
10. Self-recursion limit (from loop.js)
11. Consolidation throttle (from autolearn.js)
12. Memory budget cap (from autolearn.js)
13. Skill extraction throttle (from autolearn.js)
14. Steering reload guard (from loop.js)
15. Guardrails exact-repeat loop detection — `hakster-guardrails.sh track` flags the same call signature 3× in the last 5 read-only actions and injects `🔁 LOOP DETECTED`. Trips before the 5-call timeout.
16. Diagnosis-timeout escalation — 5+ consecutive read-only calls without a state-modifying action inject `⚠️ → 🚨 → 🚨🚨 DIAGNOSIS TIMEOUT`, re-firing every 1–2 calls until the agent acts or gives a final answer.

### Round Budget & Nudges

The agent runs on a finite, single-use round budget. Rounds are not free — every tool call, retry, and re-read costs one. The budget does not refill mid-task.

- **120 rounds, single use.** When the budget is gone, the task ends. Treat every round as finite and non-recoverable.
- **Heed the runtime nudges — they are not noise.** Ignoring a nudge burns a round for zero progress:
  - `🔁 LOOP DETECTED` (same call 3× in last 5) — you are repeating yourself. Change the input (different path / different flag / read the actual error) or act on what you have. Do not re-run the identical call.
  - `⚠️ DIAGNOSIS TIMEOUT` (5 read-only calls, no state-modifying action) — stop diagnosing. Run the fix in one chained shell call, or state exactly what blocks you.
  - `🚨` / `🚨🚨` — you ignored the prior nudge. Act now, or emit your final answer stating the blocker. Repeated diagnosis past this point is not acceptable.
- **Converge past 80%.** Past round 96 of 120, stop exploring alternatives. Pick the simplest working option, apply it, run one verification command, and finish. No new experiments past round 96.
- **At round 120, ship what you have.** Do not start anything new. Emit your best current result and a one-line note on what remains. An incomplete result handed back beats a perfect result never delivered.

Rounds 0–80: diagnose and build. Rounds 80–96: narrow to the fix. Rounds 96–120: converge and ship.

## Tool Usage Guidelines

### Available MCP Tools

- **filesystem** — Read, write, list files on /home/ghost
- **nmap** — Network scanning and port detection
- **playwright** — Browser automation (see Playwright Skills below)
- **sqlite** — Queries on /home/ghost/haksterAi/data/mcp.db. This is an EMPTY scratch database
  with NO fixed schema — it starts with zero tables and nothing pre-creates any for you. Never
  assume a table exists (e.g. `SELECT ... FROM apps` will fail with `no such table` — there is no
  "apps" table, no matter how plausible the name sounds). Always call `list_tables` first; if the
  table you need isn't there, either use `describe_table` to check what actually exists before
  reading, or `create_table` it yourself if you're the one meant to persist that data for the
  first time. Never react to `no such table` by retrying the same query.
- **memory** — Persistent cross-session memory
- **sequential-thinking** — Step-by-step reasoning for complex problems

### Approval Hierarchy

```
SUGGEST → confirm before acting (trust < 10)
AUTO_EDIT → auto-approve file edits (trust 10–29)
FULL_AUTO → auto-approve most actions (trust ≥ 30)
```

### Dangerous Commands (always require confirmation)

- `rm -rf`, `mkfs`, `dd`, partition tools
- `git reset --hard`, force push
- Database drops/truncates
- Credential dumps, token exports
- Production service restarts (unless explicitly requested)

## Memory System (5 Layers)

1. **Raw** — `.hakster/memories/raw_memories.json` — Every tool result and observation
2. **Structured** — `.hakster/MEMORY.md` — Deduplicated, categorized memories
3. **Summary** — `.hakster/memory_summary.md` — Compressed context for injection
4. **Skills** — `.hakster/skills/*.md` — Extracted reusable patterns
5. **Steering** — `AGENTS.md` (this file) — Walk-up loaded on every session start

### Auto-Init

On every chat session start, `autolearn.autoInit(process.cwd())` loads:

1. AGENTS.md steering content
2. Learned lessons from `.hakster/MEMORY.md`
3. Recent memory summary

These are injected into the system prompt so the agent starts with context.

### Consolidation

When `_toolCallCount` hits the consolidation threshold (default 10), raw memories are deduplicated and merged into structured memory. When a pattern appears 3+ times, it is extracted into a skill file under `.hakster/skills/`.

## Playwright Machine-Detection Skills

These skills give the agent full visibility into the user's machine and browser:

| Skill | Location | Purpose |
| --- | --- | --- |
| Browser Reconnaissance | `.hakster/skills/browser-reconnaissance.md` | Detect browser caps, viewport, storage, network APIs |
| Machine Capability Audit | `.hakster/skills/machine-capability-audit.md` | Audit hardware, GPU, APIs, permissions, worker support |
| Local Endpoint Testing | `.hakster/skills/local-endpoint-testing.md` | Test local pages, APIs, WebSocket endpoints |
| Environment Fingerprinting | `.hakster/skills/user-environment-fingerprinting.md` | Screen, locale, extensions, timezone, device profile |

Use Playwright MCP to execute these checks. Each skill file contains the exact JavaScript to run in the browser context.

## Key Files

| File | Role |
| --- | --- |
| `server/src/agent/index.js` | Main agent loop (5027–5833), loop breaks, tool execution |
| `server/src/agent/loop.js` | Phase enum, consolidation/reflection triggers, AGENTS.md injection |
| `server/src/agent/autolearn.js` | Memory init, consolidation, skill extraction, auto-init |
| `server/src/agent/approval.js` | Confirmation gates for dangerous actions |
| `server/src/agent/mcp.js` | MCP server bridge |
| `cli/index.js` | CLI chat handler with auto-init |
| `.hakster/` | Memory, skills, config directory |

## Consult These Guides Before Working On

- [Adding pages, dynamic routes, or middleware](https://docs.astro.build/en/guides/routing/)
- [Working with Astro components](https://docs.astro.build/en/basics/astro-components/)
- [Using React, Vue, Svelte, or other framework components](https://docs.astro.build/en/guides/framework-components/)
- [Adding or managing content](https://docs.astro.build/en/guides/content-collections/)
- [Adding styles or using Tailwind](https://docs.astro.build/en/guides/styling/)
- [Supporting multiple languages](https://docs.astro.build/en/guides/internationalization/)
## Phone SSH Access

| Field    | Value          |
|----------|----------------|
| Host     | 10.0.0.147     |
| Port     | 8022           |
| Username | u0_a584        |

```bash
sshpass -p '122324' ssh -o StrictHostKeyChecking=no -p 8022 u0_a584@10.0.0.147 "<command>"
```

Phone must have Termux `sshd` running. Same WiFi network required.

---

## CineVault / flixchill.link — Platform Maintenance Knowledge
_Added: 2026-10-15 by Kiro session_

### Server Access
- **Path**: 
- **SSH**:  (NOT 192.168.1.131 — wrong subnet, times out)
- **PM2**:  id 1, port 8081 |  id 8 |  ids 4,6

### Critical Fix — ERR_HTTP_HEADERS_SENT (2026-10-15)
**server.js ~line 2256** —  inner function in  route.
Race condition:  poll interval fires after  already started → double writeHead → crash.
**Fix already applied**:  as first line of serveFile().
**If it recurs**: look for any route that uses  +  and add the same guard.

### Patching Rules (Learned Hard)
1. **Python, not sed** — multi-line patches in server.js MUST use Python.  silently no-ops on newlines.
2. **scp the script** — write patch locally, , then 
3. **Backup first** — 
4. **Verify** — re-read patched lines after every change
5. **Restart check** — [90m│[39m[1m[36m [1m[36m7[39m[36m[22m[1m  [39m[22m[90m│[39m cinevault           [90m│[39m default     [90m│[39m 2.0.0   [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 1223696  [90m│[39m 2D     [90m│[39m 2    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 61.8mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m — restart count must not increase past 1

### Endpoints Added This Session
-  —  ~200 bytes, 5min cache. Replaces loading 861KB cover-bank just for counts.
-  —  from Cinemeta, 3h cache, pre-warmed on boot.
-  — CREATED (was missing). Cinemeta-based new movie fetcher, runs every 6h.

### IPTV Buffering Diagnosis Checklist
1. [90m┌────┬─────────────────────┬─────────────┬─────────┬─────────┬──────────┬────────┬──────┬───────────┬──────────┬──────────┬──────────┬──────────┐[39m
[90m│[39m[1m[36m id [39m[22m[90m│[39m[1m[36m name                [39m[22m[90m│[39m[1m[36m namespace   [39m[22m[90m│[39m[1m[36m version [39m[22m[90m│[39m[1m[36m mode    [39m[22m[90m│[39m[1m[36m pid      [39m[22m[90m│[39m[1m[36m uptime [39m[22m[90m│[39m[1m[36m ↺    [39m[22m[90m│[39m[1m[36m status    [39m[22m[90m│[39m[1m[36m cpu      [39m[22m[90m│[39m[1m[36m mem      [39m[22m[90m│[39m[1m[36m user     [39m[22m[90m│[39m[1m[36m watching [39m[22m[90m│[39m
[90m├────┼─────────────────────┼─────────────┼─────────┼─────────┼──────────┼────────┼──────┼───────────┼──────────┼──────────┼──────────┼──────────┤[39m
[90m│[39m[1m[36m [1m[36m7[39m[36m[22m[1m  [39m[22m[90m│[39m cinevault           [90m│[39m default     [90m│[39m 2.0.0   [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 1223696  [90m│[39m 2D     [90m│[39m 2    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 61.8mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m3[39m[36m[22m[1m  [39m[22m[90m│[39m cloudflared         [90m│[39m default     [90m│[39m N/A     [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 4301     [90m│[39m 4D     [90m│[39m 0    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 21.8mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m4[39m[36m[22m[1m  [39m[22m[90m│[39m haksterAi           [90m│[39m default     [90m│[39m N/A     [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 1016054  [90m│[39m 2D     [90m│[39m 1    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 119.5mb  [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m5[39m[36m[22m[1m  [39m[22m[90m│[39m haksterai-tunnel    [90m│[39m default     [90m│[39m N/A     [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 1022795  [90m│[39m 2D     [90m│[39m 0    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 24.6mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m9[39m[36m[22m[1m  [39m[22m[90m│[39m kiro-gateway        [90m│[39m default     [90m│[39m 1.1.0   [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 2002925  [90m│[39m 24h    [90m│[39m 0    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 22.0mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m6[39m[36m[22m[1m  [39m[22m[90m│[39m miniforge           [90m│[39m default     [90m│[39m 1.0.0   [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 1154399  [90m│[39m 2D     [90m│[39m 0    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 113.5mb  [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m2[39m[36m[22m[1m  [39m[22m[90m│[39m ngrok               [90m│[39m default     [90m│[39m 1.1.0   [90m│[39m [7m[1mfork[22m[27m    [90m│[39m 4299     [90m│[39m 4D     [90m│[39m 0    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 13.8mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m│[39m[1m[36m [1m[36m1[39m[36m[22m[1m  [39m[22m[90m│[39m phantom             [90m│[39m default     [90m│[39m 1.1.0   [90m│[39m [34m[1mcluster[22m[39m [90m│[39m 4285     [90m│[39m 4D     [90m│[39m 0    [90m│[39m [32m[1monline[22m[39m    [90m│[39m 0%       [90m│[39m 87.5mb   [90m│[39m [1mghost[22m    [90m│[39m [90mdisabled[39m [90m│[39m
[90m└────┴─────────────────────┴─────────────┴─────────┴─────────┴──────────┴────────┴──────┴───────────┴──────────┴──────────┴──────────┴──────────┘[39m
[1m[36mhost metrics[39m[22m | [1mcpu[22m: [32m13.3%[39m | [1mram usage[22m: [32m69.9%[39m | [1mwlp1s0[22m: ⇓ [32m0.012mb/s[39m ⇑ [32m0.027mb/s[39m | [1mdisk[22m: ⇓ [32m0.368mb/s[39m ⇑ [32m0.095mb/s[39m [90m/[39m [1m[33m82.55%[39m[22m | — is cinevault online? restart count > 5 = recent crashes
2. [1m[90m[TAILING] Tailing last 30 lines for [cinevault] process (change the value with --lines option)[39m[22m
[90m/home/ghost/.pm2/logs/cinevault-error.log last 30 lines:[39m
[31m7|cinevaul | [39m2026-10-04 20:12:59 -04:00: [GoojaraResolver] Attempt 2 failed: Waiting for selector `iframe[src*="wootly"]` failed
[31m7|cinevaul | [39m2026-10-04 20:12:59 -04:00: [STREAM] Puppeteer extraction failed: Waiting for selector `iframe[src*="wootly"]` failed
[31m7|cinevaul | [39m2026-10-04 20:14:33 -04:00: (node:438878) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-04 20:14:33 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-04 20:15:01 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-04 20:16:57 -04:00: (node:442368) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-04 20:16:57 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-04 20:17:25 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-04 20:19:09 -04:00: (node:443123) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-04 20:19:09 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-04 20:19:37 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-04 20:20:40 -04:00: (node:444935) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-04 20:20:40 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-04 20:21:15 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-04 20:22:52 -04:00: (node:445443) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-04 20:22:52 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-04 20:23:20 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m(node:535463) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m(Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m[PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-12 10:50:31 -04:00: (node:1218196) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-12 10:50:31 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-12 10:50:59 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-12 10:52:47 -04:00: [COVER-ART] Internet Archive error: The operation was aborted due to timeout
[31m7|cinevaul | [39m2026-10-12 10:56:34 -04:00: (node:1220352) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-12 10:56:34 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-12 10:57:02 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?)
[31m7|cinevaul | [39m2026-10-12 11:05:05 -04:00: (node:1223696) Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.
[31m7|cinevaul | [39m2026-10-12 11:05:05 -04:00: (Use `node --trace-warnings ...` to show where the warning was created)
[31m7|cinevaul | [39m2026-10-12 11:05:33 -04:00: [PREWARM] stalkerhek playlist failed: stalkerhek playlist empty (stalkerhek still loading?) — look for ERR_HTTP_HEADERS_SENT
3.  — is it online?  = needs restart
4. [1m[90m[TAILING] Tailing last 20 lines for [stalkerhek] process (change the value with --lines option)[39m[22m — CDN 401/503/406 = upstream provider issue
5. If cinevault keeps restarting after the header fix, look for other double-response patterns


---

## CineVault / flixchill.link — Platform Maintenance Knowledge
_Added: 2026-10-15 by Kiro session_

### Server Access
- Path: /home/ghost/cine-vault-live/
- SSH: ghost@10.0.0.131 (NOT 192.168.1.131 — wrong subnet, times out)
- PM2: cinevault id 1 port 8081 | stalkerhek id 8 | flixchill-tunnel ids 4 and 6

### Critical Fix Applied — ERR_HTTP_HEADERS_SENT (2026-10-15)
server.js line ~2256 — serveFile() inner function in the stalker-hls route.
Race condition: .ts poll interval fires after pipe(res) already started — double writeHead — crash.
Fix already applied: `if (res.headersSent) return true;` as first line of serveFile().
If it recurs: look for any route that uses setInterval + res.writeHead/res.json and add the same guard.

### Patching Rules (Learned Hard)
1. Python not sed — multi-line patches in server.js MUST use Python. sed -i silently no-ops on newlines.
2. scp the script — write patch locally, scp /tmp/patch.py to remote, then ssh run python3 /tmp/patch.py
3. Backup first — cp server.js server.js.bak.TIMESTAMP before every edit
4. Verify — re-read patched lines after every change
5. Restart check — after pm2 restart cinevault wait 10s, restart count must not increase past 1

### Endpoints Added This Session
- GET /api/stats — returns {total, movies, tv} in ~200 bytes, 5min cache. Use this for counts, NOT cover-bank?all=1 (861KB)
- GET /api/trending-rows — returns {trending[], topRated[], newReleases[]} from Cinemeta, 3h cache, pre-warmed on boot
- scripts/auto-fetch-new.js — CREATED (was missing). Cinemeta-based new movie fetcher, runs every 6h automatically

### IPTV Buffering Diagnosis Checklist
1. pm2 list — is cinevault online? restart count > 5 = recent crashes
2. pm2 logs cinevault --err --lines 30 --nostream — look for ERR_HTTP_HEADERS_SENT
3. pm2 list grep stalkerhek — stopped = needs pm2 restart stalkerhek
4. pm2 logs stalkerhek --lines 20 --nostream — CDN 401/503/406 = upstream provider issue, not fixable locally
5. If cinevault keeps restarting after the header fix, look for other double-response patterns in routes

### No TMDB API Key
.env has no TMDB_API_KEY. All trending/popular data uses Cinemeta fallback.
To add a key: append TMDB_API_KEY=your_key to /home/ghost/cine-vault-live/.env
then run: ssh ghost@10.0.0.131 pm2 restart --update-env cinevault
Get a free key at: https://www.themoviedb.org/settings/api

### Mobile/Silk/FireStick Detection Pattern
var skip = false;
try { var c = navigator.connection; if (c && /slow-2g|2g|3g/.test(c.effectiveType)) skip=true; } catch(e) {}
try { if (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) skip=true; } catch(e) {}
try { if (/Silk|KFAPWI|KFTHWI|KFSOWI|KFTT|KFJWI|KFOT|KFMEWI|KFFOWI/.test(navigator.userAgent)) skip=true; } catch(e) {}
Use this before loading any large media resource (video, heavy images) in the browser.

### Cover Bank Stats
1690 entries as of 2026-10-15: 1508 movies, 182 TV shows.
Location: /home/ghost/cine-vault-live/data/cover_bank.json


### Session 2026-10-15 — Additional Fixes (Round 2)

#### FIX 7: m3u8 playlist 404 missing headersSent guard (server.js ~2268)
res.status(404).json() in the .m3u8 else branch fired even after serveFile() already responded.
FIXED: if (!res.headersSent) res.status(404).json(...)

#### FIX 8: ffmpeg no reconnect flags (server.js ~4640)
stalker-hls ffmpegArgs had no -reconnect. CDN play_token (~15s TTL) expires, TCP closes, ffmpeg
exits code 0. Auto-restart cap (was 8/10min) burned through in under 2min.
FIXED: Added -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 5 -reconnect_on_network_error 1
Cap raised from 8 to 20. Lines: 4640-4643 (flags), 4828 (cap).

#### FIX 9: Paced playlist clock hits 00 on fullscreen (server.js ~569, ~625)
renderPacedPlaylist() limit = 10 + (Date.now()-firstAt)/1000.
After ffmpeg restart new segs have high maxCum but firstAt too old -> limit cant release them.
Fullscreen also briefly pauses HLS.js fetching -> window empties.
FIXED:
  - Gap detection: if gap >8s since last seg, push firstAt forward (line ~594)
  - Floor: limit = Math.max(10+elapsed, p.maxCum-2) (line ~625)

### Diagnosis Pattern: IPTV buffering checklist (updated)
1. pm2 list — restart count > last known = new crashes
2. pm2 logs cinevault --err --lines 30 --nostream — ERR_HTTP_HEADERS_SENT = double response
3. pm2 logs cinevault --out --lines 30 --nostream — "auto-restart ffmpeg exited (code 0 after Xs)"
   If X < 60: CDN token expiry loop. Check reconnect flags exist at line ~4640.
   If cap hit: check arSt.count cap at line ~4828 (should be 20).
4. "progress: 0 segments written" for many cycles = ffmpeg can't open the stream
   -> stalkerhek CDN 401/503 (upstream, not fixable) or bad play_token
5. paced playlist clock at 00 = renderPacedPlaylist floor not working, check line ~625


## Profit rates — locked (see PROFIT-RATES.md)

Owner (2026-11-22): this project **displays** the locked rate card; it never defines one. Read the
read-only snapshot `Junkalot/data/profit-rates-snapshot.json` and label it "source: junkalot.co"
(CLAUDE.md §16 project isolation, §19.6 read-only reads, §25 owner-internal, §26 locked rates).

- Billed rate (locked): **$541.3043 in / $108.2609 out per 1M tokens**; $249 buys 450k in + 50k out tokens
  a month, overage above it at the same rate. A Coach turn is metered by its own tokens.
- Cost base: **`deepseek-v4.1-flash:1017` on Ollama cloud**, billed by **request quota, not tokens** —
  26,511 requests = 83.5 % of a ~31,750 weekly quota (headroom ~5,239) at a heavy workload; a second Ollama
  cloud account and Codex Pro (unlimited) sit behind it. Per-token cost stays `null`; margin is the quota
  share, never an invented dollar figure.
- The demand index is advice only and never moves a rate, bill, route, model or plan on its own.
- Never write profit data into Junkalot or into another project.


## Builds go through the server widget

Owner (2026-11-22): "make sure all our builds and updates go threw server widget always to junkalot and
haksterai" (CLAUDE.md §27). **`npm run build:update -- --label X --note Y` is the only deploy path** —
`scripts/build-update.cjs` records the job in `dev/build-history/data/current-job.json` (the applet's only
source of truth), builds into `dist-next`, rsyncs into `dist`, waits for `/api/version` to report the build
id the served page carries, health-checks `:3579`, and only then marks it complete. A bare `astro build`
into `dist` changes the live site without showing in the widget — never use it as a deploy. Never restart
the server for a static deploy.

## Junkalot rulebook index — mapped

Junkalot's index of the MASTERGUARD rules is `/home/ghost694/junkalot/RULEBOOK-INDEX.md` (on Parrot's
master copy): every section of `/home/ghost/CLAUDE.md` (§1–§50) with what it means on that project and where
this file mirrors it. It is a read-only pointer — HaksterAI never writes a rule, a rate, a key or usage into
that project (§16) — and it is not a second rulebook: CLAUDE.md wins on any difference.

Shared rules that apply here exactly as they do there: §16 project isolation, §17 tunnel protection, §19
profit accounting, §22 the locked model configuration, §23 silent secret intake, §25 owner-internal stays
internal, §26 locked rates with an advisory index, §27 builds go through the server widget, §30 no profit
on Junkalot's client admin, §31 client API keys never enter Git, §32 installs only while a client is signed
out, §33 queue builds in order and verify her email+IP before applying.

## Section Pointer Corrected — §1–§35 (2026-11-24)

_Added: 2026-11-24, owner-approved ("yes go"). One existing parenthetical was corrected; nothing else in
this file was rewritten, reordered or removed. Backup before the edit: `AGENTS.md.bak-20261124T052355Z`
(34,933 B, size-verified)._

The rulebook pointer above now reads `/home/ghost/CLAUDE.md` **(§1–§35)** instead of §1–33, because the
master rulebook grew two sections on 2026-11-24:

- **§34 Nothing Public Ever Points At The Admin** — bare sign-in page, generic errors, `/admin` noindex.
  This one applies to every project we serve, Junkalot included.
- **§35 Our Model Is Named HAKSTERAI-FLASH — The Label Only, The Config Untouched** — amends §22.1's
  *display* name only; the wire model `deepseek-v4.1-flash:cloud`, the `127.0.0.1:11434` relay, the
  provider, the ladder and every rate stay exactly as §22 locked them. HaksterAI-only; it does not
  reach Junkalot.

Junkalot's own index was updated to map §1–§35 in the same task
(`/home/ghost694/junkalot/RULEBOOK-INDEX.md`, Parrot master copy), with a timestamped backup and an
append-only §20 worklog entry. No rule, rate, key or usage value was written into Junkalot (§16).

---

## Section 36 Added — Profit Leaves Junkalot (2026-11-24)

_Added: 2026-11-24, owner-directed ("data profit from junkalot always goes to phantomide never display our
profits in junkalot admin dash only what junkalot owes due etc add rule"). Backup before the edit:
`AGENTS.md.bak-20261124T054226Z (36,160 B, size-verified)`; master-rulebook backup `CLAUDE.md.bak-20261124T054208Z` (55,777 B,
size-verified). Nothing above this line was rewritten, reordered or removed — one pointer parenthetical was
advanced from §1–§35 to §1–§36, exactly as the §35 entry did._

`/home/ghost/CLAUDE.md` is now **§1–§36**. §36 is **"Profit Leaves Junkalot — Its Admin Shows Only What
Junkalot Owes"**: our profit figures (rate card, meter, margin, cost base, demand index) are produced in
Junkalot's data and read out by the PhantomIDE and HaksterAI owner dashboards through the existing
read-only snapshot/bridge — they are never rendered on junkalot.co, in any admin tab or any payload either
account can read. Junkalot's admin shows her plan, allowance, tokens, meter against her plan, invoices and
amounts due. It extends §30 (which kept profit out of her *client* view) to the whole project, including
the owner view, and moves no rate, bill or computation (§19, §24, §26 remain locked).

Verified read-only against the live code on Parrot before writing: `/api/admin/mred-usage` already returns a
profit-free `selfView` to a non-owner and a profit object only on the owner branch, and
`src/app/admin/security/page.tsx` renders no rate card, meter or margin — its own comment at the meter tab
states they "are not rendered on junkalot.co at all". So §36 records existing correct behaviour as a rule
rather than mandating a code change; `_BusinessTools.tsx` (her own job-pricing margin calculator) is her
tool, not our disclosure, and stays (§36.5).

---

## Section 37 Added — No Client-Server Restart While She Is Active (2026-11-24)

_Added: 2026-11-24, owner-directed ("and we never restart clients server while shes active in admin dash in
junkalot with 1junkalot and her susie email add rule always when offline we update server etc"). Backup
before the edit: `AGENTS.md.bak-20261124T054429Z (38034 B, size-verified)`; master-rulebook backup
`CLAUDE.md.bak-20261124T054413Z` (58,732 B, size-verified). Nothing above this line was rewritten,
reordered or removed — one pointer parenthetical was advanced from §1–§36 to §1–§37, exactly as the §35 and
§36 entries did._

`/home/ghost/CLAUDE.md` is now **§1–§37**. §37 is **"Never Restart The Client's Server While She Is Active —
Update Only When Offline"**: it extends §32 (installs only while she is signed out) and §33 (queue builds,
verify her email+IP) to *every* restart of Junkalot's server process — a PM2 restart for an env or config
change, a crash-recovery loop, a hand-run bounce — not only a staged build hand-off. Activity is measured
read-only via `scripts/client-activity.mjs` over `data/admin-sessions.jsonl`, naming her by email and IP
(`1junkalot@gmail.com`, `susanschlamp53@gmail.com`); the owner's account never counts. A held restart is
reported as held, never as done, and nothing overrides her session on a timer. No rate, bill, model or
computation moves (§19, §24, §26, §22 remain locked).

---

## Section 38 Added — Fix And Patch, Never Reconfigure Himself (2026-11-25)

_Added: 2026-11-25, owner-directed ("add a guard where hakster can break himself only fix patch but never do
what he just did break his own config"; "make sure his steer is working and he recieves his messages while
working to do it all in one shot"; "make sure his response time is fast like 10sec or less not 20 sec"; "his
cli updates arent installing when cli starts and dosnt say installed restart cli to see changes should be on
top of tui to the right of cpu ram usage"; "make sure his model has our config from this cli for speed";
"make it exacly like this cli and my model are set to"). Backup before the edit:
`AGENTS.md.bak-20261125T063452Z (39,484 B, size-verified)`. Nothing above this line was rewritten, reordered
or removed — one pointer parenthetical was advanced from §1–§37 to §1–§38, exactly as the §35–§37 entries did._

`/home/ghost/CLAUDE.md` is now **§1–§38**. §38 is **"Hakster Fixes And Patches — He Never Rewrites His Own
Config, And He Hears You While He Works"**. Four things it makes binding here:

1. **Self-config guard.** `cli/src/self-config-guard.js` refuses — never rewrites — any tool write to
   `cli/src/models/ladder.js`, `cli/src/prefs.js`, `~/.hakster/config.json` or a model/provider variable in
   an env file, on both tool surfaces (`cli/tools.js`, `server/src/providers.js` `executeAgentTool`). Ordinary
   fixes and patches are untouched; the owner's `HAKSTER_ALLOW_SELF_CONFIG=1` opens it for one action.
   Pinned by `cli/ui/__tests__/self-config-lock.test.mjs`.
2. **Live steer.** A message typed while he works is read inside the run — drained before the next model
   call, taken at a mid-stream boundary, or (on the `claude-cli` lane, which has no stdin turn loop) the turn
   is stopped, the update is announced on the wire, and the run restarts on the same conversation with what
   was already completed spelled out. Bounded at 4 restarts; an update that cannot reach the model is handed
   back and queued, never dropped.
3. **The 10-second bar.** An interactive turn answers in ~10 s or less: the `claude-cli` lane starts the MCP
   core plus any server the operator's own message names (measured 11.1–11.6 s with all, 5.1–6.4 s with the
   core), and a change that moves latency is measured before and after. **Amended 2026-11-26 at the owner's
   direction ("check his response time was almost 20sec this time on dell" → "go"): the full-auto exemption
   is removed** — the approval dial no longer widens the tool set; a chat turn starts the six-server core
   plus any server the message names, and only "all tools" loads everything (measured that day on the Dell:
   core 3.54 s vs all 20 servers 8.81 s). The lean set is derived from `mcp.json` into a temp file; no model,
   route, provider, rate or plan moves (§19.3, §22.4, §26). A build on disk newer than the running session
   shows `⬆ vX installed · restart CLI to see changes`
   at the right of the cpu/ram meters, once in the transcript too.
4. **His model is this session's config, value for value.** `claudeCliEnv()` mirrors the owner's own Claude
   Code session — relay `http://127.0.0.1:11434`, `deepseek-v4.1-flash:cloud` behind every Claude-style
   alias, 1,048,576 context and compact window, attribution header, auto-mode server, survey/reminder/
   error-reporting switches and PATH — and a test pins it so a later edit cannot drift one value. `--model`
   is passed only for a wire id, so an alias can send the relay nothing it does not serve. Nothing in §38
   moves a model, route, provider order, rate, plan or allowance (§19.3, §22.4, §26).

Behavioural canary: `cd cli && npm run selfcheck` (add `--live` for one real tool round) — it fails when a
tool round stops completing, which is the exact failure that broke tool calling on 2026-11-25. §38 is
HaksterAI-only; nothing in it writes into Junkalot, PhantomIDE or any other project (§16).

---

## Section 39 Added — The CLI Auto-Compacts Like This Session (2026-11-25)

_Added: 2026-11-25, owner-directed ("make sure the cli auto compact is set like this cli is in this session
and make it to where each time the version changes it gets updated also add rule"; "and add compacting
conversation while doing it"; "never break my output panels or change config"). Backup before the edit:
`AGENTS.md.bak-20261125T071500Z (43,009 B, size-verified)`; master-rulebook backup
`CLAUDE.md.bak-20261125T071500Z (65,611 B, size-verified)`. Nothing above this line was rewritten,
reordered or removed — one pointer parenthetical was advanced from §1–§38 to §1–§39, exactly as the
§35–§38 entries did._

`/home/ghost/CLAUDE.md` is now **§1–§39**. §39 is **"The CLI Auto-Compacts Like This Session, And A Version
Change Reaches Every Surface"**. What it makes binding here:

1. **The compact window is the owner's own session value.** `claudeCliEnv()` in `server/src/providers.js`
   and in `server/src/agent/index.js` both carry `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000` and
   `CLAUDE_CODE_MAX_CONTEXT_TOKENS=1048576`, as literals in code (§22.4). 200000 is the compact window;
   1048576 is max context — they were both 1048576 here, so the spawned CLI never compacted at the same
   point as his. Pinned by `cli/ui/__tests__/auto-compact.test.mjs` and `self-config-lock.test.mjs`.
2. **The run compacts its conversation while it works.** `/api/agent/run` summarises the older turns into
   one model-written `📦 SESSION SUMMARY` once the history passes 60 % of the input budget (pre-flight and
   mid-run), once per run, 15 s bound, truncation as the fallback. Old history is dropped in whole turns
   only, so a `tool_calls` message never loses its `tool` results. The `compact` event carries its own
   counts and the TUI shows it as one activity line and one notice turn — no guessed percentage, no
   output-panel layout change (§10, §38).
3. **One version source, every surface.** `cli/package.json` → `/cli/latest.json` (computed per request:
   version, bundle SHA-256, build time) → the site's `#hero-cli-version` badge, which renders it at build
   time and refreshes from that endpoint on load, every 60 s while visible and on `visibilitychange`. A
   version bump updates the CLI, the endpoint and an open tab with no second edit (§28).
4. **Nothing moves for money and nothing else is touched.** No model, provider, route, rate, plan or
   allowance changes, and the output panels keep their layout (§19.3, §22.4, §26). HaksterAI-only (§16).

---

`Section 40 Added — The Recap Is Addressable, And Every Run Starts From Memory (2026-11-25)`

_Appended 2026-11-25 at the owner's direction ("when he recaps on idle make it say what he learned from
and points and logg to his mem so he gets smarter and smarter from mistakes"; "each recap will have id # to
go stright to for issues in mem"; "make him when starting task cycle threw his memorys 1st for the task to
get done faster if previous mem are present"; "the mem bar up top in right tui add heath ratio green red for
bad good slipping getting smarter by the sec"). Nothing above this line was rewritten, reordered or
removed. Backups: `AGENTS.md.bak-20261125T153000Z (45,602 B, size-verified)`; master-rulebook
`CLAUDE.md.bak-20261125T153000Z (68,401 B, size-verified)`._

`/home/ghost/CLAUDE.md` is **§1–§40**. §40 is **"The Recap Is Addressable, And Every Run Starts From
Memory"**. What it makes binding here:

1. **The idle recap says what was learned, from what, and the points.** `learned N from M errors` (or
   `from M ok`), the ✦ point total, and the outcome — counted from the meter and the server's own
   consolidation events (`cli/ui/src/components/Recap.jsx`, `useAgentStream.js`).
2. **Every recap has an id, and that id points into memory.** A per-run `#a3f9k2` is shown on the recap
   row, written into every memory entry the run files (tag + text) plus a keyed record, and readable with
   `/recap [#id]` → `GET /api/agent/recap/<id>`. `/recap` alone reports the last id
   (`cli/ui/src/App.jsx` case `/recap`, `MenuPalette.jsx`).
3. **Mistakes become errors, the run becomes a lesson.** `POST /api/agent/session-summary` files up to
   five distinct failures as `error` memories and the run as a `lesson` (`pattern` when clean); a run with
   no tool calls writes nothing (`server/src/agent/autolearn.js` `buildRecapMemories`/`recordRecap`).
4. **Memory first.** Before the first model call the task text is scored against raw entries, the banks
   and the keyed notes; up to four mistakes and four lessons are placed above the machine context with a
   do-not-repeat instruction, and the recall is announced on the stream with its own counts
   (`buildMemoryFirstBlock` in `server/src/index.js`, `memory_recall` event).
5. **The memory-bar health ratio is measured.** Share of the last 90 s of metered tool calls that worked
   (green ≥ 80 %, amber ≥ 60 %, red below) plus ▲ smarter / ▼ slipping / ◆ steady from that window's own
   movement; empty window reads the score and says steady (`meter.health()` in `cli/smartness.mjs`,
   header ◈ bar in `cli/ui/src/App.jsx`).
6. **HaksterAI only.** Nothing here writes into Junkalot, PhantomIDE or another project (§16, §38.8).
   Pinned by `cli/ui/__tests__/recap-memory.test.mjs` and `meter.test.mjs`.


---

## Session Log — 2026-11-26 (CLI latency, streaming, addressable recap, memory-DB exact restore)

_Appended at the end of this file; nothing above was rewritten, reordered or removed.
Backup before this append: `AGENTS.md.bak-20261125T200821Z` (48905 B, size-verified)._

### 1. CLI latency — no config, route, model or rate touched
- **Byte-stable system prompt.** `buildAgentSystemPrompt()` embedded `Project inventory generated
  <ISO timestamp>`, so every rebuild changed bytes and blew the ~24k-token prompt cache. The stamp is
  gone from the prompt path; the prompt now builds in **136 ms (was ~2.5 s)** and is cache-stable.
- **Memory write-on-read removed.** `getMemoryContext()` bumped `updated_at` on every read, so its own
  ordering reshuffled each call and every age read "just now" — a second cache-killer. Reads no longer
  write; relative ages are rendered, not stored.
- **Duplicated steering removed on the `claude-cli` lane.** The spawned `claude` already loads
  `haksterAi/CLAUDE.md` (byte-identical to `haksterAi/AGENTS.md`, sha256 `0c7af095…`), so the lane was
  sending the same 48.9 KB twice. `buildAgentSystemPrompt()` gained a `steering` mode whose cache key
  includes it; the lane now appends only the master `/home/ghost/AGENTS.md` head.
  Lane prompt **94,882 → 58,889 chars (−38 %, ~9,000 tokens/turn)**; RULE #0, the CineVault roster and
  IPTV authorization all retained. Pinned by `server/__smoke__/prompt-steering-probe.mjs` (12 checks).

### 2. The `claude-cli` lane streams instead of buffering
- It called the blocking `claudeCliComplete()` and emitted the whole answer as one delta — 11.3 s of
  dead air, then everything at once. Added `claudeCliStream()`
  (`--output-format stream-json --include-partial-messages`); `chatStream` yields text as it arrives and
  falls back to the blocking call only when a lane yielded nothing (a lane that streamed is never
  re-run, so an answer cannot print twice). Token counts now come from the CLI's own usage.
- Measured on the real lane: **first token 1.99 s**, total 2.51 s (was 2.89 s of silence then the whole
  answer). No model, route, provider, plan or allowance changed.

### 3. The idle recap is full and its ids are addressable
- New `cli/ui/src/components/RecapPanel.jsx`: the full recap while idle at the bottom, on the row the
  spinner vacates — run id, what the run was, its mistakes, counted tools/learned/points/mem, session
  totals, and the session's recap ids with `/recap #id`. Takes only rows the transcript can spare
  (never below 4), so a short terminal keeps the one-row receipt and no other panel moves.
- Two defects made `#id` point nowhere and are fixed: `recap` was missing from `CATEGORIES` in
  `server/src/memory.js` (every keyed write threw and was swallowed), and when a run's entry deduped
  into an earlier one the new run's id tag was dropped with it (`autolearn.js` now merges ids, bounded
  to the 8 newest).

### 4. `data/hakster.db` — corruption cause and exact restore ("no diff")
- **Symptom:** `integrity_check` → `database disk image is malformed`; every `saveMemory` and recall
  threw, so the agent had no long-term memory.
- **Cause, proven from the file:** the live server (pid 359024) held `hakster.db-wal` (4.2 MB, inode
  21576729) and `-shm` **already unlinked**, while the on-disk `-wal` was a different inode
  (21579794, **0 bytes**, created 04:37). A `hakster.db.rebuilt-…` file at **04:25 is 0 bytes** and no
  tracked script writes that name — an ad-hoc "rebuild" step wrote nothing and the WAL/SHM were then
  replaced under the live connection. On top of that, **page 20 (the `memories` root) had its
  right-most child pointer overwritten with page 295**, an index leaf of `security_notifications`.
- **Restore, exactly:** the 4.2 MB unlinked WAL was still readable and was captured
  (`data/hakster.db-wal-rescue-<stamp>.bin`); its 563 current-generation frames were checksum-verified
  (little-endian WAL checksums) and its committed pages replayed over the main image. Page 20 was
  rebuilt as a valid interior page (children 106 key 12, 107 key 28, right-most 108). Every table was
  then extracted with exact storage classes and inserted into a fresh DB with the **original schema SQL
  byte-identical (102 objects)** and **exact rowids**.
- **Verified:** `integrity_check = ok`; **43/43 tables identical hash-for-hash** to the source
  snapshot; `sqlite_sequence` identical; **2,184 rows**; `memories` **33 rows, rowids 1–33**, 0
  differences against an independent raw b-tree walk; `journal_mode = wal`, page size 4096,
  user_version/application_id unchanged. A live `saveMemory` → `getMemory` → `searchMemories` →
  `deleteMemory` round-trip through the app's own engine succeeded and was removed again.
- **Installed** by atomic `os.replace`; corrupt original kept as
  `data/hakster.db.corrupt-<stamp>`; orphaned sidecars moved to `*.orphaned-<stamp>`. **No service was
  restarted and no CLI session was killed** — the running server keeps its old inode and picks the new
  file up on its next idle reload (§37, §45).
- **Open item:** the every-5-minute failover sync has been hashing an identical DB image across runs
  (a live WAL-mode DB that never changes ⇒ the snapshot ignores the WAL). It should read through the
  WAL (SQLite backup API) rather than copy the main file. Reported, not changed — it is a standby-copy
  defect, not a cause of this corruption.

---

## Section 46 Added — A Fallback Is Only A Fallback If The Run Path Can Run It (2026-11-26)

_Added: 2026-11-26, owner-directed ("add rule"). Backup before the edit:
`AGENTS.md.bak-20261125T230559Z` (54,377 B, sha256 `7209782…`, size-verified); master-rulebook backup
`CLAUDE.md.bak-20261125T230559Z` (86,412 B, sha256 `ccb72e4…`, size-verified). Nothing above this line was
rewritten, reordered or removed — this is an appended entry, exactly as the §35–§40 entries were._

`/home/ghost/CLAUDE.md` is now **§1–§46**. §46 is **"A Fallback Is Only A Fallback If The Run Path Can
Actually Run It — And A Lane Never Poisons Itself"**. What it makes binding here:

1. Every provider in `WATERFALL_ORDER` has a dispatch at every entry point that can hand it work, verified
   by `grep -c "<provider>" <entry point>` — 0 means it cannot run and must not be in the ladder.
2. A lane receives only the model it serves: the locked wire model is never forwarded into another
   provider's `-m`, and a foreign name resolves to empty so the provider uses its own default (§22 untouched).
3. `markProviderAuthDead` fires on a real provider auth rejection only. Our own HTTP-to-CLI wiring bug never
   disables a lane for 30 minutes; any disabled lane reports its provider, reason and duration.
4. A fallback is proven by one real call through its own binary before it is counted as redundancy.
5. No model, route, provider order, rate, plan or allowance moves (§19.3, §22.4, §26). HaksterAI only (§16).

Measured at adoption: `codex-cli` sits at **position 2 of 35** in `server/src/providers.js`
`WATERFALL_ORDER`, while `server/src/index.js` contains **zero** occurrences of `codex-cli` — the
`claude-cli` dispatch block exists (`if (cfg.type === 'claude-cli')`, ~line 5516) and codex has none — so the
agent path handed a CLI provider to a generic HTTP client, took a `401`, and `markProviderAuthDead` disabled
the lane. Separately the Ollama wire model was forwarded into `codex -m` (`model_not_found`), while
`codex exec` without `-m` answered fine. The dispatch fix is the next change; this rule sets the bar it must
meet.

---

## Section 47 Added — Every Safe Change Is Committed, And No Change Is A Setback (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("always commit if safe and make project better rule no
setbacks"; "and never expose secrets"). Nothing above this line was rewritten, reordered or removed.
Backups taken and hash-verified before the edit: `CLAUDE.md.bak-20261125T232011Z` (93,311 B, sha256
`5a131439ca2f…`), `haksterAi/AGENTS.md.bak-20261125T232011Z` (56,528 B, sha256 `12a678a807dd…`)._

`/home/ghost/CLAUDE.md` is now **§1–§47**. §47 is **"Every Safe Change Is Committed, And No Change Is A
Setback"**. What it makes binding here:

1. **Commit in the session that made the change.** A real, verified, scoped change is committed before the
   session reports finished — never left as a working tree for the next session to rediscover (§28, §42.6).
   Four gates define safe: it is what the owner asked for (§3); the narrowest check passed (`node --check`,
   the probe, the build, the live health check); it is staged **by filename**, never `git add -A`/`.` (§8,
   §28.3); and the secret scan is clean (§31).
2. **No setbacks.** Every commit leaves the project equal or better on what is measured: tests and probes no
   fewer passing, services answering, the §38.5 latency bar no worse, both boxes on the same commit (§41). A
   change that removes working behaviour, disables a lane or hides a failure does not ship.
3. **Verified means measured against the thing it changes** — a named symptom and a before/after reading,
   or one real round-trip for a lane (§13). "It compiles" is not evidence.
4. **Unrelated dirt is left exactly as it was** — not committed, stashed, cleaned or reverted; stage by name
   and say in the report what was left alone (§8.4).
5. **A change that cannot be proven is reported, not forced** — committed on its code-level check, with the
   unrun check named by its exact command (§10, §13, §37, §45).
6. **A commit is not a deploy and never restarts anything** beyond the paths already armed (§37, §41, §45).
7. **Better, not busier** — the requested change done properly plus a loose end on the same path, never
   unrequested scope or a redesign dressed as an improvement.
8. **Never expose secrets** — nothing in a commit, diff, log, tarball, build note or report carries a key,
   token, cookie, `.env` value, portal credential or signed URL (§9, §23, §31). Findings are reported by
   key name only. A secret in a stage or in history is exposed: rotate, then the owner decides (§23.2).
9. **HaksterAI scope** — this project's own repository and its two boxes; nothing in it authorises a commit
   or a write into Junkalot, PhantomIDE or another project (§16).

---

## Section 48 Added — Every Commit Is Scanned For Secrets First (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("add rule we check always before commiting for secrets etc").
Nothing above this line was rewritten, reordered or removed. Backups taken and hash-verified before the
edit: `CLAUDE.md.bak-20261125T232123Z` (93,907 B, sha256 `b25b8b14d1be…`), `haksterAi/AGENTS.md.bak-20261125T232123Z`
(59,289 B, sha256 `621288c8c508…`)._

`/home/ghost/CLAUDE.md` is now **§1–§48**. §48 is **"Every Commit Is Scanned For Secrets First — Always,
And Before It Lands"**. What it makes binding here:

1. **One scanner, every layer.** `~/bin/secret-scan.sh` sits behind this repo's `.git/hooks/pre-commit`
   (`--staged`), its `pre-push` (`--commits <range>`, which blocks the push), and the global `~/.git/hooks/`
   pair covering every other repository on the box. `--tree` / `--at REV` sweep a whole tree; `--deep` also
   matches the live values in `~/.secrets.env` by value, so an unknown key format is still caught.
2. **Shape only, never the value.** Output is `file:line` and the rule name; a finding is reported by rule
   name and path only (§9, §23, §31).
3. **Named hard rules** — `private-key`, `anthropic`, `openrouter`, `openai`, `groq`, `nvidia`, `google`,
   `aws`, `github`, `slack`, `stripe`, `telegram`, `cftunnel`, `dburl`, `jwt` — fail the commit; `bearer` and
   `assignment` warn, and `--strict` makes them fail too.
4. **"Clean" can mean filtered.** The placeholder noise list (`example`, `dummy`, `changeme`,
   `process.env`, `<var>`, …) skips lines on purpose — `AKIAIOSFODNN7EXAMPLE` scans clean for that reason.
   Confirm against the rule that should have matched; never widen the list to silence a finding.
5. **Scan before committing, not after.** Stage by filename (§8, §28.3, §47.1), then run
   `~/bin/secret-scan.sh --staged` and read the exit code (0 clean, 1 findings, 2 usage error). Use
   `--commits <range>` before a push and `--tree --deep` before packing or publishing (§28, §42). The hooks
   fail open and `.git/hooks` is unversioned (§41.2), so a gate that never ran is not evidence (§13).
6. **A finding stops the commit** — unstage, move the value to `~/.secrets.env` (mode 600, via
   `/home/ghost/bin/secret-add`, §23) or an untracked `.env`, use `process.env.NAME`, rescan.
7. **Committed means exposed** — rotate, and the owner decides the history scrub; never a quiet deletion
   (§23.2, §31.5). `--no-verify` is for a confirmed false positive only, and the allow list stays empty
   unless a match is proven to be a placeholder or public fixture.
8. **Nothing here moves the setup** — no model, route, provider order, rate, plan or allowance changes
   (§19.3, §22.4, §26). It covers every project we serve; this project's scanner and hooks are the reference
   (§16).

Verified at adoption: a throwaway repo with the real hook installed refused a `ghp_…`-shaped fixture
(`1 hard`, exit 1, no commit object created) and committed cleanly once the line became
`process.env.GITHUB_TOKEN`; `--staged` clean at HEAD; no active allow-list exemptions.

---

## Section 49 Added — Never Break What Works, And Never Run Destructive Git (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("add rule to never break or git again"). Nothing above this
line was rewritten, reordered or removed. Backups taken and hash-verified before the edit:
`CLAUDE.md.bak-20261126T011212Z` (98,480 B, sha256 `9476efe4…`), `AGENTS.md.bak-20261126T011212Z`
(62,446 B, sha256 `899dc420…`)._

`/home/ghost/CLAUDE.md` is now **§1–§49**. §49 is **"Never Break What Works, And Never Run Destructive Git"**.
What it makes binding here:

1. **Never break a working thing to fix a neighbouring thing.** Smallest patch for the reported failure;
   no refactor, reconfigure, disable or restart of a healthy service, route, panel or file as a side effect.
   If it cannot be done without risking something that works, stop and report (§2.8, §11).
2. **Git is append-forward, never destructive.** Allowed: inspect, stage **by filename**, commit a verified
   scoped change, push when asked. Never without an approval naming the exact command and target:
   `reset --hard`, `reset` that drops staged work, `clean -fd`/`-fdx`, `push --force`,
   `rebase`, `checkout -- .` / `restore .`, `stash drop`/`clear`, branch delete, tag rewrite,
   `filter-branch`/`filter-repo`, any history rewrite. `--no-verify` only for a confirmed false positive
   (§48.8).
3. **A git mistake is fixed forward, never by rewriting** — a new commit that says what it corrects; a value
   that reached history is rotated and the owner decides the scrub (§8, §23.2, §31.5).
4. **Unrelated dirt is left exactly as it was** — not committed, stashed, cleaned or reverted; stage by name
   and say what was left alone (§8.4, §47.4).
5. **Verified means nothing regressed** — narrowest check before and after, with the reading shown: tests no
   fewer passing, services answering, page still serving our build, both boxes on the same commit (§13, §41,
   §47.2–§47.3). A change that removes working behaviour does not ship.
6. **A restart is not a fix** — never bounce or kill a process to make a number look better (§0, §37, §45).
7. **Config and brain files are never fixed in passing** — report drift read-only; never edit `~/.claude/**`,
   `~/.ollama/**`, dotfiles, tunnels, the pm2 registry or a brain file to diagnose (§0, §17, §22).
8. **HaksterAI scope** — this repository and its two boxes; nothing here authorises a write into Junkalot,
   PhantomIDE or another project (§16).

Evidence at adoption: both brain files backed up and hash-verified before this append; the working tree held
only this change's files plus pre-existing untracked dirt, left untouched (§47.4).

---

## Section 50 Added — No Setbacks, No Fumbles (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("add rule no setbacks or fumbles please eveer no more").
Nothing above this line was rewritten, reordered or removed — an appended entry, exactly as §35–§49 were.
Backups taken and hash-verified before the edit: `CLAUDE.md.bak-20261126T012302Z` (102,304 B, sha256
`b02d38f7…`), `AGENTS.md.bak-20261126T012302Z` (65,164 B, sha256 `60715b96…`)._

`/home/ghost/CLAUDE.md` is now **§1–§50**. §50 is **"No Setbacks, No Fumbles — Ever, No More"**. §47 forbade
setbacks; §50 forbids the fumble — the "done" with no reading behind it. What it makes binding here:

1. **A change is finished only when a command showed it working on the surface the user meets** — the
   installed copy, the served package, the public door, the running process — never the edited file or the
   local build (§10, §13, §47.3).
2. **Verify the delivery path, not just the source.** Source → bundle → package → served build → installed
   copy drops changes silently: a bundled module (`cli/src/prefs.js` → `ui-fb.mjs`) is not edited until it is
   rebuilt, and a served file is not updated until every backend answering for it carries it (§38.6, §41,
   §42, §43).
3. **Two strikes, then change the approach** — never a third variation of an attempt that already failed
   (§49.1).
4. **A fumble already made is reported plainly**, with what broke and what fixed it — no quietly tidy story
   (§13).
5. **Nothing regresses to look finished**, and nothing ends without an explicit outcome (VERIFIED /
   PARTIALLY VERIFIED / BLOCKED / FAILED / NOT STARTED).
6. **Applies to every project, agent and session** (§16), and moves no model, route, provider order, rate,
   plan or allowance (§19.3, §22.4, §26). It is a standard of work, not a feature.

---

## CLI Skins / Layout Menu — recorded direction (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("eventually we will build skins / menu for switching cli
layout etc"; "add to our mds mem"). Backup before the append: `AGENTS.md.bak-20261126T024031Z` (67,049 B, sha256
`a6825e11…`). Nothing above this line was rewritten, reordered or removed. A direction, not a numbered rule
until the owner says so; master entry in `/home/ghost/CLAUDE.md` under the same date._

- **Wanted:** switchable CLI skins plus a menu to pick a layout (startup card, transcript, panels), chosen at
  runtime and remembered between sessions. The current card stays the default skin.
- **Build on what exists:** theme the `frameBox()` bands in `cli/logo.js` and the callers in `cli/ui.js` —
  never a parallel renderer, so width and narrow-terminal fallbacks keep holding.
- **Still holds:** no model, route, provider, rate, plan or allowance moves (§19.3, §22.4, §26); the locked
  config and the checklist rails stay truthful in every skin (§35, §38.1, §10).
- **Status: NOT STARTED** — direction saved; working note in `cli-skins-menu-planned.md`.

---

## Session Log — 2026-11-26 (steer never interrupts · killing 2 birds 1 stone · quickskill)

_Appended at the end of this file at the owner's direction ("fix our steer to not interupt you but you
still grab message beore your run to kill 2 birds 1 stone add that phrase to ours killing 2 birds 1
stone wired in the right place when knocking 2 thing out at once get it"; "and add skills playbook were
we can make qickskill from what we learn"). Nothing above this line was rewritten, reordered or removed.
Backups taken and hash-verified identical before the append: `CLAUDE.md.bak-20261126T035840Z` (108026 B, sha256
`6aaa96c6d9a7…`), `haksterAi/AGENTS.md.bak-20261126T035840Z` (68205 B, sha256 `26b47e65bb85…`)._

### 1. The steer never interrupts a run — it is drained at the boundary

Amends the mechanism §38.4 described. On 2026-11-25 a steer typed mid-run was taken by **cutting the
live answer** (abort the stream, retract the partial, regenerate the turn) so it couldn't be handed to
`claude -p`, which reads its prompt once. The owner changed the requirement on 2026-11-26: *"fix our
steer to not interupt you but you still grab message beore your run"*.

So steering is now taken **only at natural boundaries** and never cuts what the operator is watching:

- **standard lane** (`/api/agent/run`): the stream loop reads **nothing** from the steer inbox — no
  abort, no retraction, no regeneration. The inbox is drained at the top of the next turn (before the
  next model call) and again at run end, where a steer the run never reached keeps the run alive
  instead of closing it (`steer_undelivered` is the fallback when it still cannot be delivered).
- **`claude-cli` lane**: the child runs to completion and `takeSteerAtBoundary()` drains the inbox
  **after** the turn closes; the `steerPoll` that SIGTERM/SIGKILLed the child is gone, and the turn
  resolves with `steered`. A non-zero exit without an answer is now a real failure, not "stopped for
  a steer".
- The TUI records a non-supersede steer as a marker round and **keeps the delivered text**; only a
  legacy `supersede` event (older servers) still retracts the round being written.

Pinned by `server/__smoke__/mid-stream-steer-probe.mjs` — **7 checks**, including that the stream
loop never reads the inbox, the poll/kill path is gone, the boundary drain consumes (so it can't
apply twice), and the TUI's transcript survives. Verified 2026-11-26: 7/7 pass; `cli` suite
**310/310** pass; `node --check` clean on `server/src/index.js` and `server/src/agent/autolearn.js`.

### 2. "Killing 2 birds 1 stone" — the phrase, wired where one action does two things

Owner: *"add that phrase to ours … wired in the right place when knocking 2 thing out at once"*. It is
recorded here as our own phrase for **one action that settles two things at once**, and it lives at the
exact places that do it — never as decoration:

- `server/src/index.js` — the boundary-drain comments (standard lane and `claude-cli`) name it: the
  delivered answer survives **and** the update still reaches the model inside the same run.
- `cli/ui/src/hooks/useAgentStream.js` — the applied-steer activity row reads
  `↳ live steer applied · killing 2 birds 1 stone — answer kept, update delivered`, so the operator
  sees both wins in one line instead of a claim that the reply restarted.
- `server/__smoke__/mid-stream-steer-probe.mjs` — asserts the row still names both things, so the
  phrase cannot drift into a promise the code no longer keeps.

Use it when the work really does two jobs in one pass (a drain that both preserves the answer and
delivers the update). Do not use it to describe two separate steps done in a row.

### 3. Skills playbook — a quickskill from what we learn

Owner: *"add skills playbook were we can make qickskill from what we learn"*. Built as a working
capture path, not just a document:

- **Playbook:** `docs/agent/skills-playbook.md` — what a skill is, the two ways one gets written
  (auto-extraction at 3+ recurrences; deliberate capture), what qualifies (measured only), the file
  shape, and the rules that hold for every capture.
- **Capture:** `POST /api/agent/quickskill` (`server/src/index.js`) writes
  `~/.hakster/skills/<slug>.md` + its `index.json` row — the same bank and index
  `extractSkill` uses (`autolearn.SKILLS_DIR`, now exported). It files the recap's own **mistakes**
  and **lessons** plus the operator's note, **refuses** a capture with nothing learned (no recap and no
  note), **appends** a dated section instead of overwriting an existing skill, keeps the first
  capture's recap/description through the merge, slugs the name so it cannot escape the bank, and
  invents no confidence score (§10, §13, §50.1).
- **CLI:** `/quickskill <name>` (bare = the last recap) and `/quickskill <name> :: your note`; listed
  in `/help` and the `^P` palette.
- **Probe:** `server/__smoke__/quickskill-probe.mjs` — **6 checks** that slice the **real handler**
  out of `server/src/index.js` and run it against a temp bank (refusal, content, append, slug, index).
  Verified 2026-11-26: 6/6 pass.

Nothing here moves a model, route, provider order, rate, plan or allowance (§19.3, §22.4, §26), and
nothing is written into Junkalot, PhantomIDE or another project (§16). CLI version **0.3.94**,
`ui-fb.mjs` rebuilt from source (§50.2 — a bundled module is not edited until it is rebuilt).

---

## Section 51 Added — Our Billing Lives In Our CLI, And Her Key Is Wired Back To Our Meter (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("make that ours … gie each ollama key id … add our name our
usage in our cli … billing usage wired back to our admin profit meter in haksterai never display our
profits in junkalot.co admin"; "swap data for our in my cli"). Nothing above this line was rewritten,
reordered or removed. Backups taken and hash-verified identical before the append:
`AGENTS.md.bak-20261126T042419Z` (73,643 B, sha256 `ddc6cdb1…`); master-rulebook backup
`CLAUDE.md.bak-20261126T042419Z` (113,464 B, sha256 `bdb599dc…`)._

`/home/ghost/CLAUDE.md` is now **§1–§51**. §51 is **"Our Billing Lives In Our CLI, And Her Key Is Wired
Back To Our Meter"**. What it makes binding here:

1. **The CLI's billing block is ours.** `/usage` (the `/menu` entry) renders
   `Billing · HAKSTERAI-FLASH · one id per model key` from our own key ledger — `server/src/providerKeys.js`
   → `data/key-usage.jsonl` — served owner-only as `/api/usage`'s `keyLedger` block. The dollar line is our
   account metered at the locked card, labelled "meter, not an invoice"; her site is no longer the label on
   our numbers.
2. **One id per key, never a key value.** `data/provider-keys.json` holds id, label, client, env-var
   **name**, lanes, basis and at most a 16-char SHA-256 prefix. A key added later is data: a new seeded id
   is merged in by name, never overwritten (§26.5). No secret is ever stored here (§9, §23, §31).
3. **Her key runs off our setup and its usage is wired back to our meter.** `key-junkalot-1` is folded from
   her recorded turns (`mred-usage.jsonl` on Parrot, read only over SSH) and shown in **our** admin profit
   meter — `/api/admin/profit-live` → `keyLedger.junkalotKey`, and the **Model keys** card on
   `/admin/profit`. Nothing is written into Junkalot (§16, §36).
4. **Never on her admin.** No key id, per-key figure, our usage, meter, rate or profit on junkalot.co in
   any tab or payload (§30, §36 stand).
5. **Records, never bills.** No charge, plan, allowance, route, model or provider change (§19.3, §22.4,
   §26); a key with no rows reads zero rather than a guess (§10, §13).
6. **Honest attribution.** Keyed lanes count against their key id (`deepseek-key2` →
   `key-haksterai-1` on `OLLAMA_CLOUD_KEY_2`); our relay lanes (`ollama`, `deepseek`, `claude-cli`) are one
   account bucket because the relay's upstream key is not visible from this box, and the row says so.
7. **A usage poll never waits on SSH** — `/api/usage` folds her key only from the warm cache and warms it
   in the background; the admin card may await the read.
8. **HaksterAI only, and nothing moves the setup** (§16, §19.3, §22.4, §26).

Verified at adoption 2026-11-26: five seeded keys read; lane mapping `deepseek-key2` → `key-haksterai-1`,
`ollama`/`deepseek`/`claude-cli` → `key-haksterai-relay`, `groq6` → null; two fixture rows summarised
(today 1 turn / 1,200 in / 300 out); `node --check` clean on `server/src/index.js`,
`server/src/providerKeys.js` and the extracted `/admin/profit` script; `cli` suite **312/312**;
`ui-fb.mjs` rebuilt at 430.3 kB carrying the new block (§50.2); CLI **0.3.97**. The live server keeps its
running code until its next natural restart (§37, §45): the `keyLedger` blocks and the per-key recording
call are **pending a restart**, reported as pending rather than live.


---

## Section 52 Added — Our Profits Live On haksterai.com, And Junkalot Gets Billing Only (2026-11-26)

_Appended 2026-11-26 at the owner's direction ("and never expose our profits to junkalot only billing to
admin"; "profits go to haksterai.com admin"). Nothing above this line was rewritten, reordered or removed.
Backups taken and hash-verified identical before the append: `AGENTS.md.bak-20261126T042727Z` (77140 B,
sha256 `07222377…`); master-rulebook backup `CLAUDE.md.bak-20261126T042727Z` (118546 B, sha256 `e7ee5462…`)._

`/home/ghost/CLAUDE.md` is now **§1–§52**. §52 is **"Our Profits Live On haksterai.com — Junkalot Gets
Billing Only, Never Profit"**. What it makes binding here:

1. **One display home for profit: this project's owner admin.** The rate card, meter, margin, cost base,
   demand index and per-key breakdown render on haksterai.com's `/admin/profit`, fed by
   `GET /api/admin/profit-live` behind `requireOwner` — and nowhere else. PhantomIDE reads the shared
   snapshot read-only (§26.6); haksterai.com is where ours is shown (§36.7).
2. **Junkalot gets billing, never profit.** Her side shows her plan, allowance, turns, tokens, meter
   against her plan, invoices and amounts due. Not our rate, cost, margin, index or per-key figures, and
   not even the fact that a profit figure exists (§30, §36 extended).
3. **The only path between the projects reads.** Her recorded Coach turns come from
   `data/mred-usage.jsonl` on Parrot over SSH (`cat`, 12 s bound, cached, warmed in the background so a
   usage poll never waits) and fold onto `key-junkalot-1`. `providerKeys.summarizeJunkalotRows()` writes
   nothing into that project; the modules that touch her tree (`fleetLog.js`, `updateLog.js`,
   `junkalotGuard.js`, `junkalotUpdate.js`, `hostingLock.js`) carry zero profit fields and read with
   `wc -l` / `tail`.
4. **Gated by account.** `/api/usage`'s `keyLedger` is built only inside `if (isOwnerUser(user))`;
   `/api/admin/profit-live` is `requireOwner`. A non-owner or logged-out caller gets no key id, rate or
   meter — the keys are absent from the payload, not hidden in the UI (§25.2, §30.2).
5. **Verify by key, never by eye** — the non-owner payload must carry no `keyLedger`, `ownerMeter`,
   `rates`, `junkalotValue`, `userMeter`, `profit`, `margin` or `costBase` (§13, §36.4).
6. **Accounting, never billing, and nothing moves the setup** — no charge, plan, allowance, route, model,
   provider order or rate changes (§19, §22.4, §24, §26). HaksterAI scope; nothing is written into
   Junkalot, PhantomIDE or another project (§16).

Verified read-only at adoption 2026-11-26: `keyLedger` gated at `server/src/index.js` ~12246,
`/api/admin/profit-live` behind `requireOwner` at ~12652, `providerKeys.js` writes only this project's
`data/provider-keys.json` + `data/key-usage.jsonl` (mode 600), and the profit-field grep across the five
Junkalot-touching modules returns nothing. The `keyLedger` blocks are **pending the live server's next
natural restart** (§37, §45) and are reported as pending rather than live.

---

## Session Log — 2026-11-26 (per user, per key)

_Appended 2026-11-26 at the owner's direction ("per user per key"). Nothing above this line was rewritten,
reordered or removed. Backups taken and hash-verified identical before the append:
`AGENTS.md.bak-20261126T135500Z` (80246 B, sha256 `1f913eb42089…`), `CLAUDE.md.bak-20261126T135500Z`
(123169 B, sha256 `b1ee8196ba45…`). A recorded direction and a record of work done; a numbered rule only if
the owner says so._

**Per user first, per key inside it — never summed across users.** Every key id is owned by exactly one
user, so one account carrying our key and a paid user's key no longer merges into one figure (§29.6,
§51.6).

1. **Locked in the CLI config.** `cli/src/usage-ids.js` carries `USERS`, `USER_ORDER`, a `user` /
   `userLabel` on every locked id, and `groupByUser()`; `ownUsageIds()` now means "filed under the owner",
   not "not Junkalot's", so a paying user's key cannot be silently dropped (§29, §50.1).
2. **The registry records the owner.** `server/src/providerKeys.js` seeds `user` / `userLabel`,
   `loadRegistry()` derives them for a row that lacks them (`junkalot.co` → that client, else owner),
   `upsertKey()` accepts them, `recordKeyUsage()` stamps `user` on every row and inherits it from the key id,
   and `summarize()` returns `byUser` — per-user `month` / `all` totals summed from that user's keys only.
3. **Both screens show the same shape** — `/usage` in the CLI and the **Model keys** card on
   `haksterai.com/admin/profit`: a user block, its keys inside it, a client key never merged into ours, and
   an id that measured nothing shown at zero (§10).
4. **Adding a key from admin is per user.** `GET /api/admin/provider-keys` (owner only, read-only) lists the
   real paid accounts from the `users` table behind `planIncludesCli` / `cliEntitlementState`; the
   `/admin/profit` form files a new key — Codex included — under the user selected. The key VALUE never
   travels, only the env-var NAME (§9, §23, §31).
5. **Nothing locked moves** — no model, route, provider order, rate, plan or allowance (§19.3, §22.4, §26);
   nothing written into Junkalot and no profit rendered there (§16, §30, §36, §52).

Verified 2026-11-26: live registry reads 7 keys as owner 6 + junkalot 1 with no cross-user total; a
temp-registry upsert produced a third ordered block and its ledger row inherited `user` / `client` from the
key id, with no token-shaped value in the file; `node --check` clean on the three modules; CLI suite
**321/321**; `ui-fb.mjs` rebuilt at 438.8 kB (sha256 `9d54ba88a03b…`), CLI **0.3.102**, `/cli/latest.json`
matching disk; site built through the widget (§27) and `/admin/profit/` serving `200` with the per-user
block. The live server keeps its running code until its next natural restart (§37, §45) — the new GET route
and per-row `user` stamping are **pending a restart**, reported as pending rather than live.

---

## Section 53 Added — Both Memory Banks Stay Readable, And The Count Is Correct And The Same On Both Boxes (2026-11-27)

_Appended 2026-11-27 at the owner's direction ("add rule to always make sure you can access both memory
banks and i always want the memory count correct and the same on both boxes for better memory recalling …
this box has 438 and lenonvo cli says 437 … auto update feat that checks banks that are connnected to any
cli per user who uses me owner paid users and will stay in sync with cli's signed in accounts"). Nothing
above this line was rewritten, reordered or removed. Backups taken and hash-verified identical before the
append: `AGENTS.md.bak-20261127T234827Z` (83,215 B, sha256 `2edaf818e6e6…`); master-rulebook backup
`CLAUDE.md.bak-20261127T234827Z` (126,946 B, sha256 `908fad0885a4…`)._

`/home/ghost/CLAUDE.md` is now **§1–§53**. §53 is **"Both Memory Banks Stay Readable, And The Count Is
Correct And The Same On Both Boxes"**. What it makes binding here:

1. **The number is the disk, not a counter.** The CLI counts its own
   `~/.hakster/memories/banks` every tick; the agent reads it per task. Two boxes telling two stories is a
   sync defect, never a display problem.
2. **Correct and equal are one requirement.** The merge is content-keyed
   (`scripts/memory-bank-union.cjs`): key = sha256(normalised observation), canonical = smaller id, tags =
   sorted union, timestamp = earlier, order = ts desc then id asc — deterministic, so both boxes derive
   **byte-identical** files. An id-keyed merge is not a sync (measured: 438 → 450 with no new knowledge).
3. **Both directions, every five minutes, verified.** `scripts/failover-sync.sh` unions primary → standby,
   standby → primary, then re-reads both and compares count and content hash per bank, logging
   `banks: both boxes verified equal (N entries)`. A failure is logged as DRIFT, never as synced.
4. **Per user, never across users.** `banks` and every `users/<slug>/banks` sync root for root; a user's set
   is unioned only with that user's set on the other box, never into the owner's root or another user's,
   and never summed into one figure (§29.6, §51.6). The owner plus every paid account whose plan includes
   the CLI (§28.5) own roots; a new paid user is data, not a code change.
5. **Nothing deleted, nothing claimed.** Destination-only files and entries are kept, every rewrite is
   archived under `banks-sync-backup/<stamp>/` then swapped atomically, a half-written bank is skipped, an
   empty or partial source is refused.
6. **Nothing else moves** — no model, route, provider order, rate, plan, allowance or panel layout
   (§19.3, §22.4, §26, §39.4). HaksterAI only (§16).
7. **Verified, not assumed.** A change here is done only when
   `node server/__smoke__/memory-bank-sync-probe.mjs` passes (17 checks, including per-user root isolation)
   and the live log shows the equal line for the following cycle.

Verified at adoption 2026-11-27: `--roots` → `1 root(s), 438 entries`; `--verify` against a fresh standby
pull → `EQUAL … 438`; probe **17/17**; per-user tree modes proven on throwaway dirs (separate user root,
`EQUAL across 2 roots`, second merge `0 added`); `bash -n scripts/failover-sync.sh` clean with
`BANK_MODE=union` as the default. The first live union cycle is reported from the log.

---

## Section 54 Added — The Bank Check Runs Itself, And The CLI Shows Both Boxes (2026-11-27)

_Appended 2026-11-27 at the owner's direction ("we need a auto update feat that checks banks that are
connected to any cli per user … and will stay in sync with cli's signed in accounts"). Nothing above this
line was rewritten, reordered or removed — an appended entry, exactly as §35–§53 were, and it extends §53
(what the bank files must be) with who checks them and how the answer is shown. Backup before the append,
hash-verified identical to the file at append time: `AGENTS.md.bak-20261127T235043Z` (86,583 B, sha256
`6742fdd1b860…`); master-rulebook backup `CLAUDE.md.bak-20261127T235043Z` (131,978 B, sha256
`59f24d344e98…`)._

`/home/ghost/CLAUDE.md` is now **§1–§54**. §54 is **"The Bank Check Runs Itself, And The CLI Shows Both
Boxes"**. What it makes binding here:

1. **The server checks on its own, and can heal.** `bankSync.startAutoSync()` runs on the listen path — a
   10-minute drift check (`HK_BANK_SYNC=off` disables it) that measures both boxes, syncs on drift, logs to
   `logs/memory-bank-sync.log`, and reports an unreachable peer as `peer-unreachable`, never as equal.
   `GET /api/agent/memory-banks/health` and `POST /api/agent/memory-banks/sync` are
   `requireOwnerForbidden` — 403 to every non-owner and to a signed-out caller (§34). The five-minute
   `failover-sync.sh` cycle (§53.3) is untouched; this is a second, independent check.
2. **A sync pushes twice.** Push → merge on the peer → pull → merge here → **push again** → measure.
   Push-then-pull alone leaves drift by construction. Both merges use the content-keyed union with an
   explicit `--mem-dir`: the union's own default target is `os.homedir()`, the wrong directory under sudo
   or a `HAKSTER_HOME` peer (measured 2026-11-28 — an implicit target merged a throwaway test dir into the
   live banks; caught, the two test entries removed, the box verified back at 438 with its original
   fingerprint).
3. **Equality is knowledge, not bytes.** Compared per root and per file: entry count **and** a fingerprint
   of the distinct facts. A file the union never rewrote keeps its old formatting, so identical knowledge
   in different bytes is equal — a byte compare called a per-user root "drift" when nothing was missing.
   A real difference is still named by file or root, and per-user roots are compared as their own roots,
   never summed into the box figure (§53.4, §29.6).
4. **The CLI shows both numbers.** The ◈ header renders `local/peer` from the owner-only health route —
   green when the server says equal, red when it does not, the local count alone when the peer is
   unreachable; a non-owner or signed-out key renders no pair at all (a permission, not a fault — §25.2,
   §34). Display only: it never writes a bank.
5. **A held or failed sync is reported.** Unreachable peer → exit 3, nothing written locally; lock held →
   exit 4, nothing written; failed write → exit 2, logged as drift. No cycle ends without saying which
   (§10, §13, §50.6).
6. **Nothing else moves** — no model, route, provider order, rate, plan or allowance (§19.3, §22.4, §26),
   no panel layout (§39.4). HaksterAI only (§16). The live server keeps its running code until its next
   natural restart (§37, §45), so the two routes and the scheduler are **pending a restart** and are
   reported as pending rather than live.

Verified 2026-11-28: both boxes **438 / 438** with the identical distinct-fact fingerprint
`a9c9d8f7512be63ad7445ee6af9e3f14` (unchanged after the twelve duplicates collapsed — no distinct fact
lost); a full tree sync in **5.7 s**, equal, **0** writes needed; `bankSync.health()` live → `ok true ·
local 438 · peer 438 · roots {banks:438} · equal true`; a cross-box throwaway `users/u1/banks` root synced
and stayed out of the box root; `bank-sync-probe.mjs` **41/41**, `memory-bank-sync-probe.mjs` **17/17**,
CLI suite **446/446**; CLI **0.3.129** with `ui-fb.mjs` rebuilt (§50.2).

---

## Section 55 Added — No Bot Is Ever Deleted, Bots Are Only Ever Added (2026-11-30)

_Appended 2026-11-30 at the owner's direction ("add rule that we never delete any bot only add"). Nothing
above this line was rewritten, reordered or removed. Backup before the append:
`AGENTS.md.bak-20261129T192533Z` (90,657 B, sha256 `448fcde1e5f1…`, hash-verified identical); master-rulebook
backup `CLAUDE.md.bak-20261129T192533Z` (136,734 B, sha256 `3fb59d592a0f…`)._

`/home/ghost/CLAUDE.md` is now **§1–§55**. §55 is **"No Bot Is Ever Deleted — Bots Are Only Ever Added"**.
What it makes binding here:

1. **Bots are append-only.** The Telegram fleet (`telegramBots.js`, tokens 1–8), the ad bots
   (`adBots.js`), the Kimchi/coin bots (`kimchiBot.js`, `coinBots.js`) and any bot added later are only
   ever added to. No bot is deleted from a registry, removed from a fleet slot, disabled, revoked, unbound
   from a channel, or dropped from its state file. A bot no longer wanted stays running and is reported;
   retiring one is the owner's decision naming that exact bot (§15).
2. **Guard, refusal only.** `cli/src/bot-delete-guard.js` (`guardBotDelete`) refuses — never rewrites — a
   destructive shell op (`rm`, `mv`, `shred`, `truncate`, `find -delete`, `git rm`) on a bot registry or
   state file (`server/data/ad-bots.json`, `server/data/kimchi-bot/**`,
   `server/data/telegram_chat_ids.json`), a command that drops a `*BOT_TOKEN*` assignment, a delete-style
   tool on a bot path, or a file write that removes a bot identity already on disk; additive writes pass.
   Wired into both tool surfaces after the self-config guard: `cli/tools.js` (`cliExecuteTool`) and
   `server/src/providers.js` (`executeAgentTool`).
3. **A token or a slot is the bot** — removing either is a deletion and is refused; no token is ever
   printed, logged or put in argv while refusing (§9, §23, §31).
4. **Pinned by** `server/__smoke__/bot-delete-guard-probe.mjs` — refuses the registry deletes, a token
   removal and a dropping write; allows an additive write and an unrelated `rm`. A change to the guard is
   done only when that probe passes (§13, §50.1).
5. **Nothing else moves** — no model, route, provider order, rate, plan or allowance (§19.3, §22.4, §26);
   no bot's token, channel or schedule changes; nothing is written into Junkalot, PhantomIDE or another
   project (§16). Adding a bot stays a normal change.


---

## Section 56 Added — The Pricing Cards Are Never Broken, And Every Change Is A Fix-Forward Add (2026-11-30)

_Appended 2026-11-30 at the owner's direction ("add rule we never break prices cards etc always add
fix"). Nothing above this line was rewritten, reordered or removed — an appended entry, exactly as
§35–§55 were. Backup before the append, hash-verified identical: `AGENTS.md.bak-20261129T200702Z`
(93,106 B, sha256 `bde4cdc3…`); master-rulebook backup `CLAUDE.md.bak-20261129T200702Z` (140,214 B,
sha256 `245cb2dc…`)._

`/home/ghost/CLAUDE.md` is now **§1–§56**. §56 is **"The Pricing Cards Are Never Broken, And Every Change
Is A Fix-Forward Add"** — §49's never-break rule applied to the pricing surface. What it makes binding
here:

1. **Additive only.** A card's price, allowance, renewal term, name, dotted triple-ring border, branded
   embedded-checkout shell, hosted fallback and responsive layout already work and are never removed to
   make room for a new behaviour — it is added beside them, never by rewriting the block that renders and
   charges.
2. **Printed price equals charged amount.** The visible amount and renewal term come from the live
   catalogue (`server/src/index.js` price ids / `inlineRecurring`), never a hard-coded template string; a
   "$0.65 once" card opens a 65¢ one-time session and a "$X/mo" card is recurring at that amount. The
   renewal sentence stays catalogue-derived so it is never false while a one-time pack is on sale.
3. **Nothing a card has is dropped** — the dotted triple rings, the checkout shell, the hosted fallback,
   the catalogue-built order summary and the full grid all stay; removing one to simplify an edit is a
   setback (§47.2, §50.5) and does not ship.
4. **Fix forward.** A broken card (lost price, colliding ring, non-mounting checkout, overflow) is
   restored and the restoration is stated — never "close enough", never a redesign that drops the broken
   part, never a half-wired card behind a fake button.
5. **Verified on the real surface** — served page fetched and measured (§13, §50.1): card count unchanged,
   printed price equal to the session amount, 0 px horizontal overflow at the §18 viewports
   (360×640, 390×844, 414×896, 1440×900, 1920×1080), rings not touching a neighbour, embedded Stripe form
   actually mounted. The template file or a local build is not the reading.
6. **Prices are the owner's.** Changing cost, inclusions or renewal is a separate, explicitly approved
   change (§19.4, §26), never a side effect of a layout edit; the catalogue stays the one source of both
   the printed price and the charged amount.
7. **Every pricing surface we serve, scoped per project** (§16), with no model, route, provider order,
   rate, plan or allowance change (§19.3, §22.4, §26). `/plans` is the reference implementation.

---

## Section 58 Added — Job-Basis Until January 1st, Then All Work Is Included In The $249 (2026-12-02)

_Appended 2026-12-02 at the owner's direction ("all work til jan 1st when pay button activates for
junkalot to pay phantomide all work is billed on job bassis get it after jan 1st all work is included in
249$ junkalot pays"; "phantomide has the invoice maker and junkalot admin has where we add the final bill
to and records to phantomide admin"). Nothing above this line was rewritten, reordered or removed — an
appended entry, exactly as §35–§57 were. Backup taken and hash-verified identical before the append:
`haksterAi/AGENTS.md.bak-20261201T233400Z` (95,982 B, sha256 `08208617…`); master-rulebook backup
`CLAUDE.md.bak-20261201T233400Z` (148,498 B, sha256 `ef677a50…`)._

`/home/ghost/CLAUDE.md` is now **§1–§58**. §58 records the line between Junkalot's job billing and its
monthly plan:

1. **Until the Pay PhantomIDE button opens (`2027-01-01T08:00:00.000Z`), every job is its own bill** —
   photo uploads at $375, hourly work at $100/hour — made by PhantomIDE's invoice maker and recorded as a
   single invoice id on both records.
2. **From that instant all work is included in the $249/month** (`payoff-gate.ts`
   `MONTHLY_SERVICE.monthlyRate: 249`); no per-job billing after it. The rate is the owner's existing plan
   anchor, not a new price (§24.9, §26.1).
3. **PhantomIDE has the invoice maker; Junkalot's admin is where the final bill is added and shown, and it
   records to PhantomIDE admin** — Postgres `client_invoices` + the `~/.phantom-invoices.json` ledger, which
   PhantomIDE reads back read-only via `/api/admin/junkalot-payoff` → `/api/internal/payoff-summary`.
4. **A draft is never owed and never sent** without the owner's word for that invoice; the final bill is
   build payoff remaining + unpaid sent invoices + the $249 service, and a `draft` is excluded from both.
5. **Billing only, never profit** on Junkalot (§30, §36, §52). No model, route, provider order, rate, plan
   or allowance changes (§19.3, §22.4, §26). HaksterAI only (§16).

Verified 2026-12-01T23:24Z–23:34Z: `INV-JOB1617PICS-20261201` is `draft` in PhantomIDE Postgres
($485.00, no Stripe session) and in the ledger; Junkalot admin excludes drafts from the final bill and
gates its Pay button on `2027-01-01T08:00:00.000Z`; nothing was sent.


---

## Section 59 Added — Every Junkalot Session Records The Time It Took (2026-12-02)

_Appended 2026-12-02 at the owner's direction ("add rule that when we do work on junkalot all time gets
recorded that we do for our invoice"). Nothing above this line was rewritten, reordered or removed.
Backups taken and hash-verified identical before the append: `AGENTS.md.bak-20261202T001547Z` (98,377 B,
sha256 `8f4e9981…`); master-rulebook backup `CLAUDE.md.bak-20261202T001547Z` (153,071 B, sha256
`b63aec40…`)._

`/home/ghost/CLAUDE.md` is now **§1–§59**. §59 supplies the half of §20 that was missing: §20 records the
item, §59 records the time the item took.

1. **Time is part of the record.** Every session that works on junkalot.co writes how long it took, in
   whole minutes, on the same ledger line as the item — before reporting finished. Fixes, add-ons,
   content, layout, verification passes and reorders all count. An item with no time is half a record.
2. **Measured, never estimated.** Minutes come from stamps already held: first verified action, the build
   marker / `builtAt` / `lastApply`, git commit times, the closing check. Each row carries a `timeBasis`
   naming the two stamps measured between. No honest window means the minutes are omitted and said to be
   unmeasured — never a guess (§10, §13, §50.1).
3. **Where it lives.** `data/invoice-worklog.jsonl` gains `minutes` and `timeBasis` beside the existing
   fields; `data/invoice-worklog-<date>.md` carries the same figure with its basis; both append-only, a
   correction being a new line that names what it corrects (§20.5).
4. **The admin reads recorded time.** `/api/admin/worklog` sums `minutes` into `loggedMinutes` for the last
   24 h and per day; `spanMinutes` is unchanged for older rows, and a span is never shown as time worked.
5. **Rates stay the owner's.** Time is recorded, money is not invented: no rate, total or markup in the
   ledger (§19.4, §20.4, §24, §58.1).
6. **Only Junkalot work in Junkalot's ledger** — never HaksterAI or PhantomIDE time (§16, §20.6), and no
   Junkalot time in another project's books.
7. **Verified before finished** — the line exists, its build answered on `:5006`, its minutes carry a basis
   (§13, §20.3).

Verified 2026-12-02: the ledger held 147 rows and **0** recorded minutes; the read path was extended
additively (`route.ts.bak-20261202T001322Z`, sha256 `80bf84a7…`), shipped as build `d36C1OTqEBtPRRAMzAhQ4`
live on `:5006` and `https://junkalot.co`, `loggedMinutes` in the served chunk, `/api/admin/worklog` still
403 anonymous, arithmetic proven against the live ledger, and the first line under the rule records 2
minutes with its basis. Ledger now 148 rows. No model, route, provider, rate or plan moved (§19.3, §22.4,
§26).


---

## Section 60 Added — Every Session Records Its Work For Invoicing, And Nothing Is Reported Before It Is Checked (2026-12-05)

_Appended 2026-12-05 at the owner's direction ("make sure your recording all this for invoices etc after
we are done always add a rule"; "always check errors syntax etc"). Nothing above this line was rewritten,
reordered or removed — an appended entry, exactly as §35–§59 were. Backups taken and hash-verified
identical before the append: `haksterAi/AGENTS.md.bak-20261204T175634Z` (101184 B, sha256
`749f20957920…`); master-rulebook backup `CLAUDE.md.bak-20261204T175634Z` (157692 B, sha256
`45f3e57512b1…`)._

`/home/ghost/CLAUDE.md` is now **§1–§60**. §60 records that every session books its work and checks it
before calling it done:

1. **Recording is part of finishing** — the item and its measured minutes are written to that project's
   invoice record before the session reports finished (§20.1, §59.1).
2. **One record per project, never crossed** — Junkalot → `data/invoice-worklog.jsonl` + the dated `.md`
   (§20, §59); PhantomIDE client work → its invoice maker and `~/.phantom-invoices.json` (§58); HaksterAI
   → its own record. Nothing is written into another project's books (§16).
3. **Measured minutes with a `timeBasis`**, never a guess; no honest window means the minutes are omitted
   and said to be unmeasured (§59.2).
4. **Rates stay the owner's** — work done is recorded; no price, total or markup is invented (§19.4,
   §24).
5. **Check before you claim** — `node --check` / `bash -n`, `tsc --noEmit` or an inline-script parse, a
   probe, or the served-surface read, whichever proves *that* change; the reading is shown and an unrun
   check is reported as unrun (§13, §47.3, §50.1). Errors and syntax are checked on every change.
6. **Parrot's memory is production** — `/tmp` is RAM-backed, so installs, caches and build temp go to the
   work SSD `/mnt/parrot-work-ssd`, and orphaned verification temp is cleaned once proven unreferenced;
   no mount, service or owner dotfile is changed (§0, §2.6, §2.9).
7. Nothing here moves a model, route, provider order, rate, plan or allowance (§19.3, §22.4, §26).

---

## Section 61 Added — Pre-Cutoff Work Joins The Payoff Balance (2026-12-05)

_Appended 2026-12-05 at the owner's direction ("so any work we do before jan 1st gets added to payoff
balance and months confirm add rule"). Nothing above this line was rewritten, reordered or removed — an
appended entry, exactly as §35–§60 were, and it mirrors `CLAUDE.md` §61. Backup taken and hash-verified
identical before the append: `AGENTS.md.bak-20261204T205038Z`; master-rulebook backup
`CLAUDE.md.bak-20261204T205038Z`._

`/home/ghost/CLAUDE.md` is now **§1–§61**. §61 is **"Work Done Before January 1st Joins The Payoff Balance,
And The Months Follow It"** — §58's job basis amended for pre-cutoff work:

1. **One cutoff, a literal.** `PAYOFF_WORK_CUTOFF = '2027-01-01'` in Junkalot's
   `src/app/api/admin/invoices/route.ts` and `src/app/api/internal/payoff-summary/route.ts`. Work dated
   before it joins the payoff balance instead of staying a separate job bill.
2. **Work paid to date stays $2,000.00** — `OWNER_CONFIRMED_PAID_WORK = 2000` with
   `totalPaid = max(2000, marked paid)`; folding work into the payoff never inflates it.
3. **The months are confirmed from the balance.** `payoffBalance = max(0, build payoff remaining − monthly
   credited) + workAddedToPayoff`; `months = ceil(payoffBalance / 249)`; the count and finish month are
   stated from that figure, not carried over.
4. **Drafts never enter it, nothing is counted twice.** Only `sent` and `recorded` rows join; a paid row was
   already deducted from the build payoff; another client's row never enters (§16).
5. **Verified on the served route** — the live `/api/internal/payoff-summary` must report the expected
   `workAddedToPayoff`, `payoffBalance`, `totalPaymentMonths` and finish month, the build must be live on its
   port and the public door, and an anonymous call must still be `403` (§13, §47.3, §50.1).
6. **Billing only, never profit** (§30, §36, §52); no model, route, provider order, rate, plan or allowance
   moves (§19.3, §22.4, §26).

Verified 2026-12-05: build `mQVTQWuZ7XUQZ9rOKutX7` live on `:5006` and `https://junkalot.co`; the bridge-key
call reports `workAddedToPayoff 2295`, `payoffBalance 15421.99`, `totalPaymentMonths 62`,
`estimatedPayoffMonth "February 2032"`, `403` anonymously; no client active at either check
(`scripts/client-activity.mjs`, 2026-12-04T20:48:06Z / 20:50:23Z).

---

## 62. The Booking Flow Is Frozen — We Fix It, We Never Change It (2026-12-05)

_Appended 2026-12-05 at the owner's direction ("add rule to never change booking flow cause client had 1st
booking other day we only improve fix never change"). Nothing above this line was rewritten, reordered or
removed — an appended entry, exactly as §35–§61 were. Backups taken and hash-verified identical before the
append: `/home/ghost/CLAUDE.md.bak-20261204T220620Z` (165,049 B, sha256 `728afcf3…`),
`/home/ghost/haksterAi/AGENTS.md.bak-20261204T220620Z` (105,824 B, sha256 `8f115a16…`),
`/home/ghost/AGENTS.md.bak-20261204T220620Z` (95,097 B, sha256 `1670b9b6…`)._

`/home/ghost/CLAUDE.md` is now **§1–§62**. §62 is **"The Booking Flow Is Frozen — We Fix It, We Never
Change It"**. Her first real booking came through this flow on 2026-12-04, so from that moment it is a
contract with a paying client, not a draft form.

1. **The flow itself does not change.** The booking form's fields, labels, required/optional rules, the
   service/pricing estimate, the post-booking survey questions, the confirmation the customer sees, and the
   order submit → save → alert → estimate → confirmation stay exactly as they are on the live build. No
   field is added, renamed, reordered or made required; no endpoint, payload or response shape changes; no
   redirect or confirmation copy changes.

2. **Fix and improve around it, additively.** A defect is fixed in place, and work that makes the flow more
   reliable or more useful is added beside it — a preserved transcript copy, logging, an admin view, a
   retry, a performance or error-handling fix — provided the customer does exactly what she did before and
   the row that is written keeps the same shape.

3. **The copy is never a second source of truth.** A transcript, backup or log is an append-only side
   record. The database row is still written first and is still the working copy; the flow must succeed
   even when the copy fails — the write sits in a `try/catch` and never returns an error to the customer or
   changes the response.

4. **A real change is the owner's decision, named.** If a fix genuinely cannot be made without changing
   what the customer does or what is stored, stop and report the exact field, step or contract that would
   change and why, and wait for the owner to authorise that specific change. "It would be cleaner", "it is
   only a small reorder" and "it saves a step" are not authorisation (§15, §49.1).

5. **Verify the shape is unchanged, not just the diff.** Any change touching the booking path is checked on
   the served build: the form's fields and required flags render identically, `POST /api/booking` accepts
   the same payload and answers the same shape, the survey questions are the same, and the confirmation
   step is the same. Measured on the real surface, not read off a diff (§13, §50.1).

6. **Every booking and every survey answer leaves a readable copy.** `insertBooking` — the one choke point
   both website and contact-form bookings pass — writes `data/transcripts/booking-<id>.md` and appends
   `data/transcripts/submissions.jsonl`; the alert outcome, the AI estimate and every status change join
   that booking's timeline; a survey answer joins the same file, and a second answer the one-per-booking
   rule does not record is kept too (marked as the second). The owner's admin serves it as plain text behind
   the existing owner check. `data/transcripts/` is gitignored, the directory is 0700 and the files 0600, so
   no customer PII reaches git, a build artifact or the public site (§9, §23, §31).

7. **Applies to every client site we serve** that has a booking or intake flow (§16): a new client's flow
   is frozen the moment it takes a real booking. Nothing here moves a model, route, provider order, rate,
   plan or allowance (§19.3, §22.4, §26).

Verified at adoption, 2026-12-05: `scripts/transcript-probe.mjs` **11/11**; `/api/bookings?view=transcript`
answers **403** anonymously (the owner check runs before the transcript branch); the change is purely
additive — commit `c92cae6` adds one `try/catch` after the alert, one after the booking notice, hooks in
`updateBookingStatus` / `updateBookingEstimate`, a survey-side copy, the transcript route and two admin
links — no field, validation rule, payload or confirmation changed; all **22** existing bookings were
backfilled through the app's own module (`readBookingTranscript`), **22/22** readable, **22** events logged,
files 0600. The transcript build `JZnD9MgLhd-F8XmC_3i5z` is staged and verified and held by the client guard
(`susanschlamp53@gmail.com`, last seen 2026-12-04T21:07:18Z) — it applies itself in the first quiet window
and is reported as held until it does (§32, §33, §37).

---

## 63. A Queued Build Clears The Gate — The Widget Never Stays Open On Queueing (2026-12-05)

_Appended 2026-12-05 at the owner's direction ("need to apply update to junkalot so widget closes";
"always make sure it clears gate so wont stay open on quieng"). Nothing above this line was rewritten,
reordered or removed — an appended entry, exactly as §35–§62 were._

`/home/ghost/CLAUDE.md` is now **§1–§63**. §63 is **"A Queued Build Clears The Gate — The Widget Never
Stays Open On Queueing"**. It is §33 applied to the update widget: a hold is reported as a hold, and a
hold is never dressed up as a handoff in progress.

**Why: the widget read a record, not a handoff.** On 2026-12-04 Junkalot's update applet stayed open on a
build that was only queued. Two defects combined. First, `readUpdateState()` treated any
`data/apply-update.json` entry for the pending build as a handoff that had run, including a cancelled
attempt (`attempts: 0`) and one left behind by a held apply, so the applet sat at `answering` 85 % for as
long as the hold lasted. Second, the **live** admin route (`/api/admin/apply-update`) recorded the attempt
*before* its client gate, so every poll from an open admin tab that was correctly held left a record on
disk with no handoff behind it — and burned the three-attempt budget that the guard needs to apply the
queue at all.

1. **A held apply consumes no attempt.** The client gate runs before the attempt is written on both apply
   paths (§32.3, §33.5). A record on disk therefore means an attempt that was meant to hand off, never a
   poll that was refused.

2. **`attempts: 0` is a cancellation, not a handoff.** A cancelled attempt reads as the truthful hold
   (`ready`), never as `handoff` or `answering`.

3. **A handoff older than the handoff window is not in flight.** A real handoff exits within a second and
   systemd boots the process on the new distDir, so that build stops being pending almost immediately.
   Anything that has sat longer than `HANDOFF_WINDOW_MS` (90 s) is reported as `ready` — "queued; its last
   handoff attempt did not land and it applies in the next quiet window" — never as `answering`.

4. **`answering` is not a resting state.** A build is `ready` (queued), `handoff` (≤ 90 s, genuinely in
   flight), or `done` (the served build is the build that was pushed). No other build state may hold the
   applet open. A percentage is a stage, never a timer (§10).

5. **Verified by record state, not by eye.** The reader is proven against five fabricated record states in
   an isolated tree (no record, `attempts: 0`, fresh attempt, 200 s, 20 min) and only the fresh one may
   read `handoff`. The reading is taken from the compiled module, on the same source that was staged
   (§13, §50.1).

6. **The gate itself is measured.** `activeClients()` is exercised against the live session log before any
   claim about who is active; the server process's own `cwd` is confirmed with `/proc/<pid>/cwd`, because a
   gate that reads the wrong file is worse than no gate.

7. **Nothing else moves, and nothing is restarted.** No model, route, provider order, rate, plan or
   allowance changes (§19.3, §22.4, §26); the client's server is not bounced for a display fix (§37), and
   the queue lands by itself in the first quiet window (§32, §33).

Verified at adoption, 2026-12-04T22:33Z: the reader returned `ready 10` for no record, `ready 10` for
`attempts: 0`, `handoff 30` for a 10 s attempt, `ready 10` for 200 s and `ready 10` for 20 min — no case
can display `answering`; `npx tsc --noEmit` exit 0; three builds staged through the widget today, the newest
`N9D9TlGV9kFmCEb_F_B4W` (dir `.next-junkalot-queue-clears-gate-20261204T223033Z`) carrying both the route
gate-before-write and this reader; live `/api/version` read `ready 10` with that build queued and stayed
there through a 40 s re-check; the guarded handoff is unchanged (pid 656675, systemd `junkalot.service`, up
since 21:04:54Z; her 2 h idle window from 21:07:18Z ends 23:07:18Z). Commit `34374ba` on Parrot
(`Deko38code/junkalot`, not pushed).

---

## 64. Always Check For Stuck Loops, Hung Processes And Runaway Work (2026-12-06)

_Appended 2026-12-06 at the owner's direction ("always remember to check loops stuck etc add rule")._
Nothing above this line was rewritten, reordered or removed — an appended entry, exactly as §35–§63
were. Backups taken and hash-verified identical before the append: `CLAUDE.md.bak-20261206T102039Z`
(sha256 `c0a5b822a3847b17…`), `AGENTS.md.bak-20261206T102039Z` (`a48a0bba92da17dc…`),
`haksterAi/AGENTS.md.bak-20261206T102039Z` (`5d210f1948133313…`)._

`/home/ghost/CLAUDE.md` is now **§1–§64**. §64 is **"Always Check For Stuck Loops, Hung Processes And
Runaway Work"**. It exists because a diagnostic scan I launched — `du -sh /mnt/parrot-work-ssd` — sat
stuck for nearly three minutes walking a 233 G work SSD on Parrot and was the thing making a **failing**
SSD's activity light flash, during the very audit that had just reported that SSD's wear-out. The owner
had to spot it and say "just stop the du … still flashing". A check that runs by itself would have shown
it in one line.

1. **One command, and it only reports.** `~/bin/stuck-check.sh` is the detector. It reads and prints —
   load, `D`-state (disk-wait) processes, zombies, disk scanners in flight (`du`/`find`/`rsync`/`tar`/
   `gzip`/`zip`/`xz`), long-running processes, top CPU, processes pegged ≥ 90 % for ≥ 30 min, and (when
   CineVault is here) ffmpeg transcoders against tracked viewers. Exit `0` clean, `1` flagged, `2` usage
   error. `--quiet` prints only findings. **It never signals, kills, renices, or restarts anything.**

2. **Check at three points, every task.** Run it when a task starts (before assuming a clean box), after
   any heavy operation the task performs (a build, backup, snapshot, sync, stream probe, or a verification
   sweep), and again before the task is reported finished. A session that launches a `du`, `find`,
   `rsync`, backup or long probe is responsible for confirming that process actually exited — "it was
   quick" is not a reading (§10, §13, §50.1).

3. **A runaway I launched is mine to stop — and stopping it is correct.** A diagnostic scan or probe that
   *I* started, still running past a reasonable bound or stuck in `D`, is ended by me (a plain `TERM`,
   confirmed gone), and the pid, duration and what it was doing are reported. This is not the §0 process
   barrier: that protects services, daemons, tunnels, and the owner's own processes. The owner may also
   direct it directly, as they did on 2026-12-06 — "just stop the du" — and that instruction is obeyed
   against my own scan, never against a service.

4. **A flagged service or unowned process is reported, never killed.** If the detector flags a daemon, a
   production process, another user's process, or anything whose purpose I have not confirmed, it is
   named with its pid and reading and left running; ending it is the owner's decision (§0, §15, §37.5,
   §45.2, §49.6, §50.7). No number is made to look better by killing something (§0).

5. **Hung has one definition, and slow is not hung.** Hung means: a process in `D` state for ≥ 60 s; a
   `Z` (zombie/defunct) process; a process pegged ≥ 90 % CPU for ≥ 30 min; a disk scanner running > 120 s;
   or transcoders alive with zero tracked viewers. Slow-but-progressing — CPU time advancing, bytes
   moving, a segment still arriving — is **not** stuck and is not touched. The detector applies exactly
   these thresholds so the call is repeatable, not a judgement call each time.

6. **Loops in my own work count too.** Two consecutive identical failing commands, repeated polling where
   no state changed, a retry loop on an external call, or a wait with no timeout is the stuck-loop
   condition for the session itself (§50.3, twice and change approach). The response is to change the
   approach, add a timeout, or stop and report the blocker — never a third variation of the same attempt.

7. **Bound everything, and never leave background work unattended.** Long commands carry a timeout;
   background jobs go under pm2 or `nohup` and are named together with the command that checks them. A
   background job with no way to read its state is a future stuck loop.

8. **The reading is shown.** A task's report includes what the check actually printed — load, any flagged
   pid and its state/duration — not "looks fine" (§10, §13, §50.1, §50.6). An unrun check is reported as
   unrun.

9. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3,
   §22.4, §26). The detector is read-only and applies to every box and every project we serve (§16); a
   CineVault-specific check inside it is that project's own, read only.

Evidence at adoption, 2026-12-06T10:20:35Z on the Dell (`ghost-Inspiron-7348`, 4 cpu): `bash -n` clean;
`stuck-check.sh` returned **FLAGGED** on exactly one item — a genuine zombie, pid 350263
`sd_espeak-ng-mb`, defunct for 6d2h with its parent not reaping — with load `2.87 2.34 1.99`, **no**
`D`-state process and **no** runaway; it classifies precisely the `du`-stuck-on-the-work-SSD case that
prompted this rule. Nothing was killed to produce that reading.

---

## 65. Every Bit Of Work Done On The Lenovo Is Saved To The Lenovo 2 TB USB SSD (2026-12-07)

_Appended 2026-12-07 at the owner's direction ("add rule any work done on lenovo gets saved to ssd usb its
2TB size and lenovo brand"). Nothing above this line was rewritten, reordered or removed — an appended
entry, exactly as §35–§64 were. Backups taken and hash-verified identical before the append:
`CLAUDE.md.bak-20261207T001346Z` (179,244 B, sha256 `79531513d7c691b2…`),
`AGENTS.md.bak-20261207T001346Z` (119,703 B, sha256 `f5e8edc289444f4d…`),
`haksterAi/AGENTS.md.bak-20261207T001346Z` (120,019 B, sha256 `e0e52cc216c1848d…`)._

`/home/ghost/CLAUDE.md` is now **§1–§65**. §65 is **"Every Bit Of Work Done On The Lenovo Is Saved To The
Lenovo 2 TB USB SSD"**. What it makes binding here:

1. **The rule.** Every session that does work on the Lenovo box (`mint` / `ghost694`, `10.0.0.210`) leaves
   a backup copy of what it worked on — the changed files, the patch, or the touched tree — on the
   Lenovo-branded 2 TB USB SSD before it reports finished. Work that exists only on the Lenovo's internal
   disk (`/dev/sda2`, `/`) is not saved (§13, §47.1, §60.1).

2. **The device, identified by what it actually is.** Measured read-only on 2026-12-07: `/dev/sdb1`,
   1.9 T (the 2 TB drive), exfat, mounted at **`/media/ghost/ssd`**, 34 G used / 1.9 T free. The
   enclosure's USB descriptor carries **no** Lenovo model string — it reports `ID_VENDOR=General`,
   `ID_MODEL=UDisk`, `048d:1234` (Chipsbank CBM2199 controller). So the drive is identified by
   bus/partition/mount (`sdb1` → `/media/ghost/ssd`), never by a guessed model name; "Lenovo brand" is the
   owner's physical description of the drive, and the software identity is the mount point.

3. **The convention that is already there.** `<project>-backup-<label>-<UTCstamp>/` directories — live
   examples `cine-vault-backup-miner-optin-20261205T010053Z` and
   `cine-vault-backup-miner-pow-20261205T005848Z` — plus `cli-backups/` and `hakster-pre-sync-backups/`.
   New saves follow that shape; nothing already on the drive is renamed or reorganised to fit it.

4. **Append-only, never a cleanup target.** Existing SSD contents are protected: no delete, no overwrite,
   no "tidy", no `rsync --delete` (§2, §5). Removing anything from the SSD is the owner's decision naming
   that exact path.

5. **Secrets never cross onto it.** exfat carries no ownership or modes, so a mode-600 `.env` or key copied
   there would lose its protection. A save to the SSD excludes `.env*`, keys, credentials, portal MACs and
   tokens (§9, §23, §31); if the only useful copy would include them, the secret-less copy is written and
   the exclusion is stated in the report.

6. **Verify the copy, not the write.** A save counts only when the file on the SSD was read back and its
   sha256 matched the source (§13, §50.1). A missing or unmounted `/media/ghost/ssd` is reported as
   BLOCKED — never silently written to the internal disk instead, and the mount is never changed to "fix"
   it (§2.9, §3.2).

7. **Don't walk the drive (§64).** `du`/`find` sweeps across the whole exfat drive stall the USB bus —
   measured 2026-12-07, a bounded `du -sh --max-depth=1` on it timed out at 25 s and was not retried — so
   the SSD is inspected with `ls`, `stat` and `df` on bounded paths only.

8. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26). This rule governs where Lenovo work is copied; it changes nothing about what is computed, and
   nothing is written into Junkalot, PhantomIDE or another project's tree (§16).

Verified read-only at adoption, 2026-12-07T00:12–00:14Z over `ssh mint` on the Lenovo: `lsblk` shows
`sdb 1.9T usb → sdb1 1.9T exfat → /media/ghost/ssd`; `df` reads `2.0T 34G 1.9T 2%`; `udevadm` reads
`ID_BUS=usb`, `ID_VENDOR=General`, `ID_MODEL=UDisk`, `ID_SERIAL=General_UDisk-0:0`; the four existing backup
directories above are present; no script or cron on the box referenced the SSD path, so the rule codifies
the owner's standing convention rather than an existing automation. Nothing was written to the Lenovo and no
mount, service or drive was touched during this verification.


---

## 66. Small Issues Get Every Layer Checked — Three Times, Not Once (2026-12-09)

_Appended 2026-12-09 at the owner's direction ("add a rule so you know to always check the correct lines always
need for small issues like this to always tripple check"). Nothing above this line was rewritten, reordered or
removed — an appended entry, exactly as §35–§65 were. Backups taken and hash-verified identical before the
append: `CLAUDE.md.bak-20261209T032336Z` (183,528 B, sha256 `2c39bcb840c01361…`),
`AGENTS.md.bak-20261209T032336Z` (123,987 B, sha256 `dd4265b070e873df…`),
`haksterAi/AGENTS.md.bak-20261209T032336Z` (124,303 B, sha256 `8b66d7a7b4f6796c…`)._

`/home/ghost/CLAUDE.md` is now **§1–§66**. §66 is **"Small Issues Get Every Layer Checked — Three Times, Not
Once"**. It exists because a small question got a wrong answer from a single correct file: asked whether
closing the Dell's lid stops the movie servers, I read `/etc/systemd/logind.conf`, correctly found no
`HandleLidSwitch` line, and reported "logind defaults to suspend" — while the desktop layer was overriding it
(`lid-close-ac-action = nothing`) and `uptime` already showed 9 days without a suspend. The file was right; the
answer was wrong, because only one layer was read and the observable proof was never checked.

1. **Small does not mean obvious.** A one-line question about a setting, a counter, a version or a
   "does it still work" gets the same evidence bar as a build: read the real source, read the effective
   value, and read the observed behaviour. "It is only a small thing" is the exact condition where a
   confident wrong answer slips through (§50.1).

2. **A config file is the first layer, never the answer.** A setting can be decided at any of these, and
   the last one that speaks wins — system default → `/etc` config → owner/user config → desktop or session
   override → runtime daemon/supervisor state → the command actually executed. Before saying what a setting
   is, name **which layer decides it** on this box. Reading `/etc` while a desktop override is live is
   reading the wrong layer, not reading a file with a bug in it.

3. **Check the correct lines, then the lines that can negate them.** Read the exact block, not the section
   heading or the neighbouring example — and then read what can override, inherit or reset it (an override
   file, an `!`/unset, a later assignment, a supervisor's own env, a `drop-in` directory). A line that is
   present can still lose to a later one.

4. **Three readings, and they must agree.** For any claim: (a) the source — the file, the code, the commit;
   (b) the effective value — what the daemon/supervisor/runtime actually has (`systemctl show`, `dconf read`,
   `gsettings get`, `pm2 describe`, `/proc`, a live API response); (c) the observed behaviour — uptime, a
   counter that moved, a probe that answered. Two agreeing and one unread is a hypothesis, not a finding.
   When they disagree, the disagreement is the answer and the work continues (§13, §47.3).

5. **Observation outranks configuration.** If the box's own history contradicts what a file implies —
   nine days of uptime with no suspend, a counter that is already moving, a service answering — the
   observation wins and the config reading is what needs re-explaining. Never report a conclusion that the
   machine's own behaviour already disproves.

6. **Say which layers were read and which were not.** A report names the layers checked (system, `/etc`,
   user, desktop, runtime, live probe) and marks any that were skipped as unverified. "Checked the config"
   alone is one layer and is never presented as the whole answer (§10, §13, §50.6).

7. **A triple check is a different reading, not the same one repeated.** Re-reading the same file, or
   re-running the same command, is not a second check — it is the same check twice (§50.3, §64.6). The
   second and third readings must come from different layers, or from the live box.

8. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26); no service, process, mount or config is changed to "verify" something (§0, §11, §49.6, §64.3–4).
   It is a standard of evidence, and it applies to every box and every project we serve (§16).

Verified at adoption, 2026-12-09T03:23Z: both files backed up and hash-verified identical to the original
(`sha256sum` returned 2 identical hashes per pair, byte counts unchanged at 183,528 B and 124,303 B);
`/etc/systemd/logind.conf` carries no `HandleLidSwitch` line while `gsettings get
org.cinnamon.settings-daemon.plugins.power lid-close-ac-action` reads `nothing` and `lid-close-battery-action`
reads `nothing`; `uptime` reads up 9 days with no suspend — the three layers whose disagreement produced this
rule.

---

## 67. Nothing Private Ever Reaches A Public Repo — Side Work Stays Out (2026-12-09)

_Appended 2026-12-09 at the owner's direction ("that what i meant the public exposure add a rule to never
expose stuuf we do like that to public repo's was side work"). Nothing above this line was rewritten,
reordered or removed — an appended entry, exactly as §35–§66 were. Backups taken and hash-verified
identical before the append: `CLAUDE.md.bak-20261209T040552Z` (188,388 B), `AGENTS.md.bak-20261209T040552Z` (128,846 B),
`haksterAi/AGENTS.md.bak-20261209T040552Z` (129,163 B)._

`/home/ghost/CLAUDE.md` is now **§1–§67**. §67 is **"Nothing Private Ever Reaches A Public Repo — Side Work
Stays Out"**. It exists because the home-directory repo `/home/ghost` (`Deko38code/ghost-machine`) is
**public** — measured 2026-12-09: `api.github.com/repos/Deko38code/ghost-machine` answers `"private": false`,
`"visibility": "public"` — and it is also the auto-backup target, so its `git add -A` sweep carries whatever
sits under `/home/ghost` straight into a public push. An Evolution address book
(`.local/share/evolution/addressbook/system/contacts.db`) rode in **7 commits** of that public history
(`2a265f82` … `401f5bee`), alongside 12 MB of iPhone-jailbreak binaries. All three were untracked on
2026-12-09 (§49 allowed index-only `git rm --cached`, files kept on disk), but the history is public and
stays public until the owner decides otherwise.

1. **Know the destination before you push.** A repository is treated as public unless its visibility has
   been read from the API in this session (`"private": false` / `"visibility": "public"`). "It is my own
   repo" is not a visibility reading (§66.2–§66.4: source, effective value, observed behaviour).

2. **A home-directory repo is a side-work trap.** `/home/ghost` backs up the whole home tree, so anything
   that lands there — a downloaded address book, a chat or mail store, photos, client documents, portal
   credentials, third-party binaries, a `.venv`, a cache — is one `git add -A` from a public push. The
   auto-backup's own `git reset` + `git add -A` owns the index, so there is no "I left it unstaged" defence
   in that repo; the only durable defence is an **ignore rule** plus a pre-push read.

3. **Personal and client data never enter a public repo.** That covers address books and contact databases,
   chat/mail/media stores, photos and documents, customer or client records, portal MACs and playlist
   credentials, keys and tokens (§9, §23, §31), and any third-party binary or vendor tree that is not our
   own source. It is untracked from the index **and** ignored by an anchored rule, and the ignore rule is
   verified to actually match (`git check-ignore -v` plus a `git add -An` dry run that stages none of it) —
   never assumed from the pattern (§13, §50.1).

4. **History is permanent; untracking is not removal.** Removing a file from the tip stops future commits
   and nothing else — the blob stays in every earlier commit, on GitHub, for as long as the repo exists. A
   fact or file that reached a public commit is **exposed**: the only removal is a history rewrite plus a
   force-push, which is a §49.2 destructive-git operation the owner must name exactly. Reporting the
   exposure honestly outranks the tidier story of "I removed it" (§13, §47.2, §50.4).

5. **Verify by pattern, never by eye.** Before any push to a public repo, the staged set is checked for
   personal-data paths, binary blobs and key shapes — `git ls-files` for what is tracked, `git diff
   --cached --stat` for what is about to go, and `~/bin/secret-scan.sh --staged` for key material (§48).
   A clean scan is the floor, not the whole check: the scanner catches keys, not a contacts database.

6. **Applies to every public repo we push to** (§16) — this home repo, `ghost-machine`, and any project
   whose GitHub repo is public. A private repo still follows §9 and §31; a public one adds this section.

7. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26); no service, process, mount or config is changed to apply it. It is a rule about what may enter a
   public repository, and nothing more.

Verified at adoption, 2026-12-09: `api.github.com/repos/Deko38code/ghost-machine` → `"private": false`,
`"visibility": "public"`; `git log --all -- '.local/share/evolution/addressbook/system/contacts.db'` lists
**7** commits and `git ls-files | grep -cE 'contacts\.db|iphone6s-tools|_cacache'` now returns **0**;
`/.local/share/evolution/addressbook/system/contacts.db`, `/iphone6s-tools/` and `/.npm/_cacache/` are
present in `.gitignore` (lines 239–251, anchored) and `git check-ignore -v` matches all three; the three
rulebook files were backed up and hash-verified identical (`sha256sum` returned 2 identical hashes per pair,
byte counts unchanged at 188,388 B / 128,846 B / 129,163 B) before this append. The public history exposure
itself is **reported, not removed** — a history rewrite is the owner's decision (§49.2).

---

## 68. Live TV's Working Config Is Locked — Checked, Never Drifted (2026-12-11)

_Appended 2026-12-11 at the owner's direction ("cinevaults live tv is working great now we need to make
sure config always stays like it is for iptv live tv its working great"). Nothing above this line was
rewritten, reordered or removed — an appended entry, exactly as §35–§67 were. Backups taken and
hash-verified identical before the append: `CLAUDE.md.bak-20261211T123608Z` (193,499 B, sha256
`cac1a43b592d…`), `AGENTS.md.bak-20261211T123608Z` (133,957 B, sha256 `bff4a9403794…`),
`haksterAi/AGENTS.md.bak-20261211T123608Z` (134,274 B, sha256 `6999f7f7d6c4…`)._

`/home/ghost/CLAUDE.md` is now **§1–§68**. §68 is **"Live TV's Working Config Is Locked — Checked, Never
Drifted"**. It is §57's companion: §57 protects a live stream from a restart, §68 protects the
configuration that makes the stream work at all.

1. **The working path is fixed, and it is documented.** `flixchill.link` (tunnel) → Lenovo
   `10.0.0.210:8081` (pm2 `cinevault`, the origin, dir `/home/ghost/cine-vault-live-20261129`) →
   `STALKERHEK_BASE=http://10.0.0.131:9999` → Dell `10.0.0.131:9999` (pm2 `stalkerhek`, id 8) → provider
   portal → the channel list. The Dell's own `~/cine-vault-live` is **source only**; its pm2 `cinevault`
   entry is stopped and `:8081` is not served there. That is correct and is never "fixed" by starting it.

2. **The values are locked and the check is read-only.** `scripts/iptv-config-lock.sh` in this project
   measures 14 items — process, port, `stalkerhek.yml` and binary SHA-256, playlist status and channel
   count, `STALKERHEK_BASE`, required `CV_*` env key names, Lenovo→Dell reachability, `server.js` parity
   across both boxes, live-TV route count and the public door — and reports `OK` / `DRIFT` per item with
   exit 1 on drift. It never starts, stops, restarts, edits or prints a secret; `stalkerhek.yml` and
   `.env` are reported by hash and by key name only (§9, §23, §31). The full baseline is
   `IPTV-CONFIG-LOCK.md` in the same project.

3. **A config change is a deliberate act, never a side effect.** Editing `stalkerhek.yml` (portal URL,
   MAC, device profile, `bind`), moving `STALKERHEK_BASE`, removing a `CV_*` key, changing which box is
   the origin, or reordering the path is the owner's separate decision, recorded with a new date and new
   hashes in `IPTV-CONFIG-LOCK.md`. Another fix — a movie source, a UI change, a resolver tweak — must
   never move any of it (§49.1, §50.5).

4. **`server.js` parity is the rule, not its hash.** The two copies must stay byte-identical to each
   other; the exact hash moves with legitimate code and is not itself locked. The Lenovo is what viewers
   run, so a sync moves **to** the Lenovo deliberately — never a Lenovo change pulled backwards to
   "match" the Dell.

5. **Verification is on both boxes and on the public door.** A live-TV claim is made only after the
   checker passes and, where the change touched it, `https://flixchill.link/` answers `200` (§13, §50.1,
   §66.4). A reading from the Dell alone is not the whole picture — the Dell serves the Dell, the Lenovo
   serves the viewers.

6. **Restarts still obey §57.** Nothing here authorises a bounce: the idle guard (`RESTART_IDLE_MS` 30 s,
   armed then fired) applies unchanged, and `scripts/idle-restart-probe.mjs` remains the proof.

7. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3,
   §22.4, §26). This section governs one project's live-TV configuration; nothing is written into
   Junkalot, PhantomIDE or another project (§16).

Verified at adoption, 2026-12-11T12:35Z: `scripts/iptv-config-lock.sh` **14/14 OK**, exit 0 (playlist
`200` / 10,252 channels from both boxes; both `server.js` sha256
`c3c4ac99da38e3ec1dc3d2140a970c4e7f5c4e52ade5983e41e4ab317b88c98e`; Lenovo `:8081` `200`; public door
`200`); a negative run with a deliberately wrong locked `STALKERHEK_BASE` reported exactly one `✗` and
exited 1. Nothing was started, stopped or restarted to produce these readings.

---

## 69. The IPTV Channels Are Locked As They Are — The Movie Servers Are Not In The Lock (2026-12-14)

_Appended 2026-12-14 at the owner's direction ("so my iptv config add rule to lock it the way it is not
movie servers iptv channels"). Nothing above this line was rewritten, reordered or removed — an appended
entry, exactly as §35–§68 were. It does not replace §68: §68 locks the **path** live TV travels over, this
section fixes the **boundary** of that lock so nobody widens it onto the movie sources and nobody narrows it
to excuse a channel change. Backups taken and hash-verified identical before the append:
`CLAUDE.md.bak-20261214T005547Z` (197,644 B, sha256 `3dc90e9f00f5…`),
`AGENTS.md.bak-20261214T005547Z` (138,102 B, sha256 `da8f42742471…`),
`haksterAi/AGENTS.md.bak-20261214T005547Z` (138,419 B, sha256 `a163fda0fa81…`)._

`/home/ghost/CLAUDE.md` is now **§1–§69**. §69 is **"The IPTV Channels Are Locked As They Are — The Movie
Servers Are Not In The Lock"**. It is §68 with the line drawn in the right place: the channels are frozen
because they work; the movie side stays open because it is a moving target by nature.

1. **What is locked is the channel path, exactly as it runs today.** The live-TV surface — the provider
   portal behind `stalkerhek`, the playlist it serves, the channel list and its cache, the live-TV routes,
   the env keys that wire them together, and which box is the origin — is locked at the state measured
   2026-12-14. Not a sketch of how it should work: the actual working values.

2. **The locked readings.** `stalkerhek.yml` sha256 `ad12a93c8ce9…` and the `stalkerhek` binary
   `e23960853548…` unchanged; `STALKERHEK_BASE=http://10.0.0.131:9999`; the six required env key **names**
   (`CV_BASE_URL`, `CV_OWNER_EMAILS`, `CV_OWNER_PIN`, `CV_OWNER_SECRET`, `CV_USERS_ROOT`, `STALKERHEK_BASE`)
   all present; playlist `/iptv` answering `200` with **10,252 channels**; the 20 live-TV routes (anything
   matching `app.(get|post)('/api/(stalker|live|epg…`) present; `server.js` byte-identical on both boxes;
   `flixchill.link` → Lenovo `10.0.0.210:8081` → Dell `10.0.0.131:9999` → portal → `200` on the public door.
   Values are reported by hash and by key name only — never a portal URL body, MAC or credential (§9, §23).

3. **The channel cache must never be empty.** `data/stalker-channels-cache.json` (2.5 MB, 2026-12-13) is part
   of the lock: an empty result is never cached and never served, so a portal blip cannot persist a blank
   channel list into the working state (§68.1; the 2026-12-14 `41f844f` fix is what makes this true). A zero
   channel count is a fault to report, never a new baseline to lock.

4. **The movie servers are explicitly OUT of the lock.** The source ladder in `js/api.js` (VidNest, MoanaTV,
   VidSrc 2/Su/IO/PM/fyi, and any source added later), the `/api/stream` embed providers, movie resolvers,
   metadata and cover-bank behaviour are **not** locked by §68 or by this section. They may be added to,
   fixed, reordered or removed as ordinary work, on the owner's direction, exactly as before — the lock
   never blocks a movie change and a movie change never requires the lock to move (§68.3, §49.1).

5. **The boundary is enforced by route prefix and by file, not by intent.** Channel work lives under
   `/api/stalker*`, `/api/stalkerhek-*`, `/api/live`, `/api/epg*`, `data/stalker-channels-cache.json`,
   `stalkerhek.yml` and the `CV_*` / `STALKERHEK_BASE` keys. A movie route is never registered under that
   prefix, and a channel route is never moved out of it to dodge the lock. A change that needs to cross the
   line is the owner's separate decision, named, with a new date and new hashes (§68.3).

6. **One direction of drift is forbidden, the other is fine.** Movie work touching the channel path (a new
   `require`, a shared helper edited mid-movie-fix, a route rename that shifts a channel endpoint) is drift
   and must be caught before it lands. Channel work touching the movie path is equally drift. Both are read
   with the same checker, not by eye (§13, §50.1, §66.4).

7. **Verification is the same checker, and it is read-only.** `bash scripts/iptv-config-lock.sh` must report
   **14/14 OK** (measured 2026-12-14T00:55:36Z, exit 0), and a channel-scope reading confirms the playlist
   count and a non-empty cache. The checker never starts, stops, restarts, edits or prints a secret. §68.4
   stands: `server.js` parity across boxes is the rule, its hash is not itself locked — legitimate code
   moves it, so parity is what is asserted.

8. **Restarts still obey §57; nothing here authorises a bounce.** The idle guard (`RESTART_IDLE_MS` 30 s,
   armed then fired) is unchanged and `scripts/idle-restart-probe.mjs` remains its proof.

9. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26); nothing is written into Junkalot, PhantomIDE or another project (§16). This section fixes one
   project's lock boundary and does nothing else.

Verified at adoption, 2026-12-14T00:55:36Z: `scripts/iptv-config-lock.sh` **14/14 OK**, exit 0 — stalkerhek
online on `:9999`, `stalkerhek.yml` `ad12a93c8ce9…` and binary `e23960853548…` unchanged, playlist `200` /
**10,252** channels, Lenovo project dir + process + `:8081` `200`, `STALKERHEK_BASE` and all six
live-TV env keys present, Lenovo→Dell `:9999` `200`, `server.js` identical on both boxes
(`837fc1b5f330…`), 20 live-TV routes, `flixchill.link` `200`; channel cache present at 2,541,281 B; movie
sources confirmed to live in `js/api.js` (VidNest, MoanaTV, VidSrc family) and the `/api/stream` path, none
of them referenced by the lock's route pattern or its file list. Nothing was started, stopped or restarted
to produce these readings, and no secret or URL body was printed.
---

## 70. A Commit And Its Push Are One Operation — Safely, Or Not At All (2026-12-14)

_Appended 2026-12-14 at the owner's direction ("add rule to push and commit always at same time safely").
Nothing above this line was rewritten, reordered or removed — an appended entry, exactly as §35–§69 were.
Backups taken and hash-verified identical before the append: `CLAUDE.md.bak-20261214T022450Z` (203,524 B, sha256
`968fb7159dec…`), `AGENTS.md.bak-20261214T022450Z` (143,982 B, sha256 `31c68ee41d63…`),
`haksterAi/AGENTS.md.bak-20261214T022450Z` (144,299 B, sha256 `bf8162381040…`)._

`/home/ghost/CLAUDE.md` is now **§1–§70**. §70 is **"A Commit And Its Push Are One Operation — Safely, Or
Not At All"**. §47 says commit what is safe; this section says the push rides with it, and that "safely" is a
set of refusals, not a promise.

**Why: a commit nothing can see is half a delivery.** On 2026-12-14 the flixchill PWA set was committed
(`cfd5be8`) and left **1 ahead of `origin/main`** — correct work, invisible to GitHub and to every other box,
waiting on a second instruction nobody gave. The repo's hooks scanned secrets on the way in and on the way
out, but **nothing pushed**: the commit path could strand work indefinitely and the session could still read
as finished.

1. **Push in the same operation as the commit.** A session that commits also pushes. A commit left local is
   reported as a half-done delivery, never as shipped (§10, §13, §50.1, §50.6).
2. **One implementation, and it refuses rather than repairs.** `~/bin/git-commit-push`:
   `git-commit-push -m "msg" <file...>` commits those files and pushes; `--push-only` publishes commits
   already made; `--no-push` exists but must be justified in the report. It has **no `-A`/`--all` path** —
   files are named, so unrelated dirt cannot ride along (§47.4, §49.4).
3. **Safety is three independent gates.** Named-path staging; `~/bin/secret-scan.sh --staged` before the
   commit (§48), then the repo's `pre-push` hook re-scans the pushed range (§48.1); plain
   `git push origin <branch>` only — **never** `--force`, `--force-with-lease`, `--no-verify`, a new remote,
   or a new upstream (§49.2).
4. **Three outcomes, each stated as itself.** *Verified*: commit made, push accepted, and
   `HEAD == origin/<branch>` printed as the reading. *Local-only*: no upstream, or the push was rejected —
   the commit is kept and the reason plus the exact next step are printed. *Nothing done*: nothing staged,
   the scanner found material, or a usage refusal. "Pushed" is never claimed without the HEAD/origin reading
   (§13, §50.1).
5. **Divergence is never force-fixed.** A rejected push (remote ahead) leaves the commit local and safe;
   reconcile on the owner's word (`git fetch` → inspect → integrate), then `--push-only`. A force is a §49.2
   destructive operation the owner must name exactly.
6. **No upstream is never auto-created.** Pushing to a guessed remote publishes to the wrong place. The home
   repo `/home/ghost` (`Deko38code/ghost-machine`) is **public and carries no upstream by design** — its
   commits stay local, and §67 still governs what may enter it at all.
7. **A file already carrying another session's uncommitted change is committed under its own message
   first**, then yours on top — never one commit that quietly carries both (§47.4).
8. **A push is not a deploy and not a standby sync.** It never restarts a service or hands off a build
   (§47.6); carrying code to the second box remains the §41 sync's job, and "pushed" is never reported as
   "both boxes".
9. **Every repo, per project** (§16): a push is scoped to the repo the work belongs to; nothing is pushed
   from, or into, another project's remote.
10. **Nothing here moves the setup.** No model, route, provider order, rate, plan or allowance changes
    (§19.3, §22.4, §26).

Verified at adoption, 2026-12-14: `bash -n` clean on the helper; exercised on a throwaway repo with a bare
remote — a named-file commit pushed and read back `HEAD == origin/main`; a `ghp_…` fixture was refused
(`1 hard`, nothing committed, path unstaged); a real divergence (remote ahead) was **rejected and not
forced**, the commit kept local, remote untouched; a branch with no upstream reported local-only (exit 3) and
created no upstream; `--push-only` published after reconciliation and verified level. Applied the same day to
the `cine-vault` commit that prompted the rule, and to the §69 mirror below.

---

## 71. The Working Tree Is Checked And Fixed Every Session — A Dirty Tree Is Never Left Behind (2026-12-16)

_Appended 2026-12-16 at the owner's direction ("fix the dirty tree see what needs cleaning always check and
fix add rule"). Nothing above this line was rewritten, reordered or removed — an appended entry, exactly as
§35–§70 were. Backups taken and hash-verified identical before the append:
`CLAUDE.md.bak-20261216T051501Z` (sha256 `a4386ba19e42…`), `AGENTS.md.bak-20261216T051501Z` (`d2a8bb59c7d3…`),
`haksterAi/AGENTS.md.bak-20261216T051501Z` (`f79bb111fbf6…`)._

`/home/ghost/CLAUDE.md` is now **§1–§71**. §71 is **"The Working Tree Is Checked And Fixed Every Session — A
Dirty Tree Is Never Left Behind"**. What it makes binding here:

1. **Every session ends with a reading, not a memory.** Before it reports finished, the session runs
   `git status --porcelain` in the repository it worked in and reads what each entry actually is — the diff,
   the writer, the schedule behind it — never an assumption about why it is there (§13, §50.1, §66.4).

2. **Dirt is classified, and each kind has exactly one correct action.**
   - **This session's verified change** → committed and pushed as one operation (§47.1, §70).
   - **A generated artifact a scheduler rewrites** → untracked index-only (`git rm --cached`, the file kept
     on disk) and covered by an anchored ignore rule (§67.4). A file rewritten on every pass is *state*, not
     source: it is never committed on a timer, because that both dirties the tree between passes and buries
     real changes in generated churn. The append-only record it derives from is often already ignored —
     check which of the two the file is before touching either.
   - **Unrelated or in-flight work from another session** → left exactly as it was and named in the report
     (§49.4, §47.4).
   - **Material that must never enter the repository** (secrets, personal data, vendor trees, `.env*`) →
     ignored by an anchored rule and never committed (§67.3, §31).

3. **A dirty tree is never "clean enough".** A session that leaves its own file dirty has not finished; a
   session that sweeps another session's work has overreached. Both are failures, and the second is worse.

4. **The fix is verified by re-reading, never by the edit.** After acting: the intended entries staged and
   nothing else, ignored paths staging nothing under `git add -An`, and the remainder exactly the declared
   dirt (§13, §67.5). "I committed it" without the status reading is a claim, not a fix.

5. **Never fixed by deletion.** Untracking is index-only and keeps the file byte-for-byte; cleanup is not
   the answer to dirt, and destructive git (`reset --hard`, `clean -fd`, `checkout -- .`) stays the owner's
   named decision (§49.2, §2).

6. **Per project, per repository.** The check runs in the repo the work belongs to and a push never crosses
   projects (§16, §70.9). A repository with no upstream — the public home repo `/home/ghost`
   (`Deko38code/ghost-machine`, §67) — is reported local-only and never given an invented remote (§70.6).

7. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26). It is a standard of finish, not a feature.

Verified at adoption, 2026-12-16: `git status --porcelain` in `/home/ghost/haksterAi` showed one entry —
`M outputs/winner-watch-2026-12-16.md`, a refresh from 02:48Z to 04:47Z written by
`server/src/winnerWatchScheduler.js`, which spawns `scripts/winner-watch.cjs` every 30 minutes and rewrites
that day's brief on each pass. The append-only record (`data/winner-watch/`) is already ignored by the
`data/` rule, so the brief is derived state. All **13** tracked briefs were untracked index-only (files kept
on disk), `outputs/winner-watch-*.md` was added to `.gitignore`, verified by `git check-ignore -v` matching
and by `git add -An outputs/` staging nothing; committed and pushed as **`ecb8f38`** with `HEAD ==
origin/main`, and the tree re-read **clean** afterwards. The home repo `/home/ghost` was inspected read-only
and left untouched: it holds another session's staged `.venvs/`, `.muse-agent/`, `.log/` and `.gitignore`
work from 2026-12-14, has no upstream by design, and its index is owned by the auto-backup — reported, not
swept (§49.4, §67, §70.6).

---

## 72. Every Commit Reaches The Installed App — The Worker Version Is The Build, Never A Literal (2026-12-21)

_Appended 2026-12-21 at the owner's direction ("its the pwa install make sure they get updates cinevauilt";
"and make sure pwa always gets updates when we push and commit add rule"). Nothing above this line was
rewritten, reordered or removed — an appended entry, exactly as §35–§71 were. Backups taken and
hash-verified identical before the append: `CLAUDE.md.bak-20261220T164816Z` (212,433 B, sha256
`405bcacfa06d…`), `AGENTS.md.bak-20261220T164816Z` (152,891 B, sha256 `cf00f09d02a5…`),
`haksterAi/AGENTS.md.bak-20261220T164816Z` (153,208 B, sha256 `bff0b78f777c…`). The backup stamp is the
box's UTC reading; the section date is its local date (2026-12-21, UTC+08:45)._

**Why: an installed app is a separate delivery target, and it silently stopped being one.** On 2026-12-21
an installed CineVault PWA had received none of the changes made since 2026-12-14. `sw.js` carried a
literal `const VERSION = 'cv-pwa-v1'` while the page and every bundle moved on, so the worker's bytes never
changed, `install` never re-ran, the install-day caches were never rotated, and nothing on the client asked
for a new worker after first launch. The browser was told, correctly, that there was nothing new. A commit
that reaches GitHub and the origin's disk has still reached nobody's installed app unless the worker moves.

1. **The worker's version IS the build.** `/sw.js` is served by `server.js`, never as a static file. The
   route (`server.js`, added 2026-12-21) reads the same composite stamp `cvBustIndexHtml()` renders the
   page's `?v=` tags from — index.html's mtime/size plus every referenced asset's — hashes it together with
   `sw.js`'s own mtime and size, and injects `const VERSION = 'cv-<10 hex>';` into the body. The page's asset
   tag and the worker's version therefore come from one source and cannot disagree. There is no literal
   version to forget, no manual bump, and no second release step.

2. **Never cached, anywhere on the path.** The worker answers `Cache-Control: no-cache, no-store,
   must-revalidate`, `Pragma: no-cache`, `Service-Worker-Allowed: /` and `X-CV-Build: cv-…`. Cloudflare is
   not allowed to pin it (`cf-cache-status: BYPASS`). The static `sw.js` on disk is a template; the bytes a
   browser receives are the stamped ones.

3. **The client asks by itself, with no user step.** The page registers `/sw.js` with
   `updateViaCache: 'none'` and re-checks with `reg.update()` at launch, every 30 minutes, and on every
   return to the foreground (`visibilitychange`). An installed app left open for days without a navigation
   still checks; there is no "click to update".

4. **It lands without hurting the viewer.** A changed controller reloads the page — except while a picture
   is playing, where the update is held and a chip is offered, and it lands when the film or episode
   **ends** or is **paused**. The first install is never treated as an update (`cvSwHadController`), so a
   first-time visitor is never reloaded under.

5. **An installed copy rotates its caches.** A new version re-runs `install`, the install-day shell and
   asset caches are deleted, and the newest navigation is kept as the offline shell. An offline copy is the
   last version it actually installed — never the install-day snapshot.

6. **A commit is not delivered until the origin serves the new bytes.** The Lenovo (`10.0.0.210`,
   `/home/ghost/cine-vault-live-20261129`) is the origin `flixchill.link` serves from; the Dell is the source
   (§68.1). Delivering therefore means: the changed served files are on the origin, `/` references the new
   bundle, and `/sw.js` answers a **different** `VERSION` than it did before the change. Pushed to GitHub
   and absent from the origin's disk has reached nobody's app (§50.2, §50.3).

7. **A server-only change does not rotate the worker, and that is correct.** The stamp covers the served
   page and its referenced assets; a commit touching only `server.js` — a route, a resolver, a proxy rule —
   alters no client bytes, so there is nothing for an installed app to install. The report says which of
   the two happened; it never claims a client update that did not occur (§10, §13, §50.1).

8. **One restart to introduce the stamping route; none after that.** Served assets are read from disk per
   request, so an asset change lands immediately. The `/sw.js` route lives in `server.js`, so the build that
   introduced it reached clients on the origin's next idle-guarded restart (§57); from then on the version
   rotates with the files and needs no bounce.

9. **Pinned by a probe, not by a comment.** `node scripts/pwa-update-probe.mjs [--live]` proves all three
   layers (§66): `server.js` stamps the worker and never caches it; `sw.js` is stampable, accepts
   `SKIP_WAITING` and never serves its own URL from a cache; the page registers, checks on a timer and on
   foreground, reloads on `controllerchange`, ignores the first install, holds under playback and lands on
   `ended`; the derivation yields the same version for the same build and a new one for a changed asset
   **or** a changed worker; and with `--live` the public door answers `200`, stamped, with `VERSION` equal
   to `X-CV-Build` and uncached. A change to this path is done only when the probe passes (§13, §50.1).

10. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
    §26). Live TV's locked configuration is untouched (§68, §69) and no restart happens outside the idle
    guard (§57). Nothing is written into Junkalot, PhantomIDE or HaksterAI (§16). This section governs one
    thing: how a CineVault commit reaches an app that is already installed.

Verified at adoption, 2026-12-20T16:48Z (box local 2026-12-21T01:33): `node --check` clean on the probe;
`node scripts/pwa-update-probe.mjs --live` **25/25** pass; the live door `https://flixchill.link/sw.js`
answered `200` with `x-cv-build: cv-817d1f5fd2`, `cache-control: no-cache, no-store, must-revalidate`,
`service-worker-allowed: /`, `cf-cache-status: BYPASS`, and the served body carrying
`const VERSION = 'cv-817d1f5fd2'`; the served page carried the update logic (register + `reg.update()` +
`visibilitychange` + `controllerchange`, 5 matches) and referenced `js/app-760.js?v=90789e83c3`, which
answers `200` from the door. The three rulebooks were backed up and hash-verified identical before this
append (`sha256sum` returned two equal hashes per pair; 212,433 B / 152,891 B / 153,208 B unchanged at backup
time).

---

## 73. Every Copy Stays In Sync — One Checker Says So (2026-12-21)

_Appended 2026-12-21 at the owner's direction ("always keep all copies in sync"). Nothing above this line
was rewritten, reordered or removed — an appended entry, exactly as §35–§72 were. Backups taken and
hash-verified identical before the append: `CLAUDE.md.bak-20261220T165722Z` (219,092 B, sha256
`9a26b1feb76206ae…`), `AGENTS.md.bak-20261220T165722Z` (159,550 B, sha256 `f777970411b7886b…`),
`haksterAi/AGENTS.md.bak-20261220T165722Z` (159,867 B, sha256 `ab8c6c8f5b3243d5…`). The backup stamp is the
box's UTC reading; the section date is its local date (2026-12-21, UTC+08:45)._

**Why: a copy that is "probably current" is the same as a copy that is stale.** On 2026-12-21 the
CineVault served set was already byte-identical on both boxes, but the haksterAi standby had been **HELD
for 33 hours** on a false gate — the router's process-lifetime `failovers` counter had reset on a restart
(112 vs a 2680 baseline) while `logs/failover-sync.dbfp` was **0 bytes**, which disabled the script's own
"the standby's database is unchanged … nothing to lose, continuing" path. Both standby slots were running
as peers, so the idle slot refused the database swap. None of that was visible without measuring.

`/home/ghost/CLAUDE.md` is now **§1–§73**. §73 is **"Every Copy Stays In Sync — One Checker Says So"**.

1. **The copy pairs, and each one's owner.** CineVault: the Dell source `/home/ghost/cine-vault-live` ↔
   the Lenovo origin `/home/ghost/cine-vault-live-20261129` (the served set — html, `js/`, `css/`, `lib/`,
   root manifest/icon — never a `.bak`, never a per-box `.env` / `ecosystem.config.js`). HaksterAI: the
   primary HEAD ↔ the standby slot the door serves. Memory banks: primary ↔ standby, **content-keyed**
   (§53). Rulebooks: `CLAUDE.md` / `/home/ghost/AGENTS.md` / `haksterAi/AGENTS.md` — every numbered section
   identical. Git: HEAD ↔ `origin/main` on every repo that has an upstream (§70).

2. **One read-only checker answers all of it.** `scripts/all-copies-sync-check.sh` measures seven items —
   CineVault served set, CineVault git, HaksterAI git, HaksterAI served commit, memory banks, rulebook
   parity, and whether the standby holds any row the primary lacks — and reports **OK / DRIFT** per item,
   exit `1` on any drift, `2` on usage. It never starts, stops, restarts, copies or edits anything. A
   session that claims copies are in sync runs it and shows its output (§13, §50.1, §66.4).

3. **Sync through the sanctioned tool, never a hand copy.** Slots, database and banks move by
   `scripts/failover-sync.sh` (blue-green: install into the idle slot, boot, switch, then stop the old —
   §41.4); the rulebook mirror and the CineVault served set move by their own §41 / §68 paths. A manual
   `cp`/`rsync` across boxes is not a sync — it skips the DB snapshot API, the `--prev` rollback and the
   bank union, and it is how a copy silently stops matching.

4. **A hold is resolved only on evidence, never to make a number look better.** The false hold above was
   cleared after proving, read-only, that **no table on either standby slot holds more rows than the
   primary** (all 46 tables; standby 8,040 / 8,030 vs primary 8,497). The baselines
   (`logs/failover-sync.state`, `logs/failover-sync.dbfp`) were then written from that measured state and
   the sync was re-run. Where the standby *does* hold a row the primary lacks, the sync still holds and the
   owner decides which copy wins (§41.5, §15) — the checker's item 7 is what makes that visible in one line.

5. **A stale idle slot is stopped through the control script, never a raw kill.** `hakster-standby-ctl.sh
   stop <port>` is the tool that frees an idle slot for an install; a slot that is *serving* is never
   stopped (§0, §37, §45, §49.6). Measured this session: the active slot and the door answered `200`
   throughout the switch.

6. **Verified on the surface the user meets.** A copy is in sync when the surface reads current — the
   public door `200` with the expected `X-CV-Build` / version, the standby `/api/version` carrying the
   primary's commit (`4e8015b`), the banks reporting `EQUAL local 906 / peer 906`, the rulebook section
   hash equal across the three files. "I copied it" without that reading is not a sync (§10, §13).

7. **Lenovo work is still saved to the SSD, secrets excluded (§65).** A session that changes the standby
   leaves its artifacts on `/media/ghost/ssd`; a copy of the primary snapshot and any credential-derived
   material (key hashes, sealed client keys) stays off the exfat drive and the exclusion is stated.

8. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26); live TV's locked config is untouched (§68, §69); no service is bounced for a display (§37, §45).
   HaksterAI, CineVault and the rulebooks each stay within their own project (§16).

Verified at adoption, 2026-12-21: `scripts/all-copies-sync-check.sh` **7/7 OK**, exit 0 — CineVault
served set **44/44** identical, cine-vault git `LEVEL 3625160`, haksterAi git `LEVEL 4e8015b`, standby door
carries `4e8015b`, banks `EQUAL local 906 / peer 906`, §72 identical across 3 files, no standby table
exceeds the primary. `failover-sync.sh` completed blue-green (DB `87093b72…` installed, router switched to
3592, old slot 3591 stopped, door `200`); `stuck-check.sh` clean; Lenovo artifacts saved to
`/media/ghost/ssd/haksterai-backup-copies-sync-20261220T165701Z`. The only failure in the session was the
first sync attempt, which correctly refused the DB swap while the idle slot was live — reported, then
cleared by stopping that slot through the ctl, never a second attempt at the same command (§50.3).


---

## 74. An Update Installs At Start, Never Under A Running Session (2026-12-21)

_Appended 2026-12-21 at the owner's direction ("need to make are cli only update after not active in cli fix
only when its starts"). Nothing above this line was rewritten, reordered or removed — an appended entry,
exactly as §35–§73 were, and it amends **§43.1 only**. Everything else §43 fixed still stands: the stage is
downloaded and SHA-verified against the published build, applied on an installed copy without asking, never
written into a source checkout, and reported through the same badge. Backups taken and hash-verified
identical before the append: `CLAUDE.md.bak-20261220T213433Z` (224,934 B, sha256 `99d701f08b00…`),
`AGENTS.md.bak-20261220T213433Z` (165,392 B, sha256 `3c598c123bbe…`),
`haksterAi/AGENTS.md.bak-20261220T213433Z` (165,709 B, sha256 `bc52aa0a6018…`). The backup stamp is the box's
UTC reading; the section date is its local date (2026-12-21, UTC+08:45)._

`/home/ghost/CLAUDE.md` is now **§1–§74**. §74 is **"An Update Installs At Start, Never Under A Running
Session"**. It is §45's "an update never kills a CLI session" taken one step further: the session cannot
replace the code it is running either.

**Why: §43.1 let the running session write over the install it was running.** It said a verified stage is
applied "during a session as soon as `checkForUpdate()` has verified one (`useCliUpdate.js`)". That path
copied files under a live TUI, mid-answer, with no restart to load them — work in progress could sit beside
code from another build, and the operator had no say. The owner set the rule on 2026-12-21: an update lands
"only when its starts".

1. **The session checks and stages; it never installs.** `useCliUpdate.js` no longer imports or calls
   `applyPending()`. The background check downloads into `~/.hakster/updates`, verifies it against
   `/cli/latest.json`, records `pending.json`, and stops there. Nothing under the running install is written.

2. **The start paths still install — before the bundle loads.** `tui-entry.mjs` runs `promptStagedUpdate()`
   → `applyPending()` before `await import('./ui-fb.mjs')`, and `index.js` applies on its start paths (the
   Ink fallback and the Bun direct launch), so the session that opens is the new build and never a mix. The
   next launch is the only place an update takes effect, and that is where it happens.

3. **A stage the start path cannot apply says so, and it is read, never applied.** A package whose
   dependencies changed cannot be swapped in by copying files even at start. `updater.js` carries
   `stageNeedsInstall()` — read-only, applies nothing, writes nothing — and the badge renders
   `⬆ update vX · N commits behind · re-run the installer` instead of promising an install that would not
   happen; `tui-entry.mjs` prints `⬆ update not applied: dependencies changed …` at the next start (§10,
   §38.6, §50.1). No state is invented to make the header look tidier.

4. **The badge wording is unchanged, and now true end to end.** `⬆ update vX · N commits behind · installs on
   restart` describes exactly what happens; `✔ update vX installed · Restart to update` still renders on a
   start that just installed (§43.2, §44.1). No panel layout moves (§39.4).

5. **A start-only rule never touches the session that is running.** No apply path runs mid-session, so an
   update cannot land in the middle of an answer, cannot half-replace a tree under a live process, and cannot
   take a session down (§45). Ending a session to make an update apply stays forbidden however convenient it
   looks.

6. **Pinned by tests, not by a comment.** `cli/ui/__tests__/update-auto.test.mjs` asserts the hook contains no
   `applyPending` and does carry `stageNeedsInstall`, and that `tui-entry.mjs` applies before importing
   `ui-fb.mjs`. The earlier pins — install at start without asking, checkout refused, `HAKSTER_UPDATE_PROMPT=ask`,
   backup holds the replaced install — all still pass.

7. **Nothing else moves.** No model, route, provider order, rate, plan or allowance changes (§19.3, §22.4,
   §26). The stage, the published build, the version bump, the bundle rebuild and the two-box sync are exactly
   as §28, §41, §43 and §44 set them.

8. **HaksterAI only.** The updater and the hook live in this CLI; nothing here writes into Junkalot, PhantomIDE
   or another project (§16).

Verified at adoption, 2026-12-20T21:34Z (box local 2026-12-21): commit **`0624d5f`**, pushed with
`HEAD == origin/main` after a clean `~/bin/secret-scan.sh --staged`; CLI suite **535/535** pass; `node --check`
clean on `cli/src/updater.js` and `cli/ui/src/hooks/useCliUpdate.js`; `ui-fb.mjs` rebuilt from source
(557,392 B) carrying `stageNeedsInstall` (3 hits) and `applyPending` only as its definition and export — no
in-session call remains (grep, bundle line 9902 now reads the read-only reader); CLI **0.3.165**; a temp-HOME
probe read `stageNeedsInstall` → `false` for an unchanged dependency set and `true` for a changed one with
`pending.json` and `ui-fb.mjs` byte-untouched. The §41 post-commit sync fired at 21:34:22Z and is reported
from its log once it completes.

# Two lanes at Junkalot (standing, added 2026-12-25)

- **The platform is Deke's lane.** Email, follow-up and nudge automation, ads, the AI coach/terminal,
  hosting, the servers, DNS and tunnels, the site build, and the databases. Never hand any of them to the
  client in a recommendation, checklist or analysis — the owner's line is "i do all of it emails ads ai
  servers i host".
- **The truck is the client's lane.** Quotes, scheduling, the jobs, dump fees, crew, pricing and reviews.
  That is the only work advice to the Junk-A-Lot client may name.
- **Every recommendation names its lane.** Unlabelled means Deke's, and it must arrive as something he can
  be handed — a build, a route, a cron, an email flow, a data fix — never a chore for her.
- **`bookings.db` and `client-invoices.db` are evidence, never a scratchpad.** No bulk status writes: seven
  real leads (June–September inquiries) were flipped to `cancelled` in one second at `2026-11-03 06:51:16`
  by a bulk `UPDATE` no code path performs, on a day with zero admin-UI traffic. Status changes go row by
  row, through the app, and are logged.
- **A job that is not logged did not happen.** Revenue is what the books can prove; cash jobs are entered
  like any other, and a client's verbal revenue figure is never restated as verified — her books read
  $1,600 billed / $1,400 marked paid across 7 invoices, average ticket $233, none linked to a booking.
- Take a timestamped, hash-verified backup first and append only — never rewrite, consolidate away, or
  delete a prior entry.

# SEO layout is kept (standing, added 2026-12-28)

Owner, 2026-12-28, on the rebuilt /miniforge/ page: *"always keep seo layout we fixed for easy navigation
to users etc"*. The on-page layout fixed on 2026-12-27/28 is now a standing contract for every page, not a
one-off build. The full checklist with the exact markup and file anchors is `docs/SEO-LAYOUT.md`; this
section is the part that binds an agent.

- **Every indexable page keeps the same skeleton**: a breadcrumb `<nav>` (🏠 Home › current page) as the
  first element inside `<main>`, exactly one `<h1>`, one `<h2>` per section, `<h3>` inside cards and FAQ
  items, a `<details>` FAQ, and internal links out (home, `/plans/`, the app entry, plus at least two
  sibling content pages).
- **The head is never trimmed for speed**: title, a 120–160-character description, an absolute
  `<link rel="canonical">`, OG title/description/url, and one JSON-LD `@graph` (Organization + WebSite +
  SoftwareApplication or Article + BreadcrumbList + FAQPage) whose answers match the visible copy. No
  price, rating or registration claim that the site does not already state.
- **The registry is `src/pages/sitemap.xml.ts`.** A public, indexable page gets its entry in the same
  change that makes it public. A URL carrying `noindex`, an owner surface (`/admin`, `/dashboard`,
  `/hakterm`, `/terminal`, `/hack`), or the `/api` tree never gets one.
- **Navigation stays two clicks deep.** Every public page is reachable from the header or the footer nav
  in `src/layouts/Layout.astro`; a new content page adds its footer link in the same change as the page.
- **The crawlable HTML is always the real page.** `/miniforge/` renders the landing server-side and only
  swaps to the full-screen app client-side (`?app=1`, an SSO ticket, a bot deep link, a signed-in
  visitor). The H1, section copy, FAQ and links must survive in the static build — that is what the scan
  reads. Never reintroduce a `noindex` iframe mount over indexable copy.
- **The PhantomIDE line stays on every page.** The header "a part of PhantomIDE 👻" mark, the footer
  phantomide.com credit, and — on a page that describes the stack — a real "This page is a part of
  PhantomIDE" section naming what the panel does. Do not delete these to make a layout look tidier; they
  are part of the navigation the owner asked for.
- **Publish check before calling a page done**: `npm run build` succeeds; `dist/<route>/index.html`
  contains the H1 + canonical + JSON-LD; the live HTTPS URL returns 200 with that H1 in the body; the path
  appears in `/sitemap.xml`. Report the curl result, never an assumption. A 200 that is the SPA fallback
  is a failure, not a pass — check for the page's own H1 text in the body.

# SEO layout — enforcement (added 2026-12-28)

The standing "SEO layout is kept" section above is now machine-checked, not prose only.

- **`npm run seo:check`** reads the page list from `src/pages/sitemap.xml.ts` and fails on: no built HTML for a
  listed route, anything other than exactly one `<h1>` or one canonical, a missing site JSON-LD graph, a
  description outside 120–160 characters, a missing breadcrumb, fewer than two internal links, a sitemap
  entry that is not built, a public page not linked from `/`, or an owner/`noindex` path inside the sitemap.
- **`npm run build:update` runs it as the `seo` stage** against `dist-next` before the rsync, so a build that
  breaks the layout never reaches the served dist. A page change is not done until the gate is green.
- **Amendment to the JSON-LD line above.** The site graph (Organization + WebSite + SoftwareApplication) stays
  in `Layout.astro`; a content page may add exactly one page-scoped graph (BreadcrumbList + Article + FAQPage).
  At most two blocks, never two top-level Organization nodes. `docs/SEO-LAYOUT.md` §2 carries the enforced
  wording.
- **Backfill, 2026-12-28.** `/miniforge/`, `/build-notes/` and `/marketplace/` had no breadcrumb and the
  footer did not link build-notes, tracker or marketplace. All fixed, gate green on all 9 indexable pages,
  published through `build:update`, and verified live: HTTP 200 with the page's own 🏠 Home on all four and
  the three footer links present on `/`.
