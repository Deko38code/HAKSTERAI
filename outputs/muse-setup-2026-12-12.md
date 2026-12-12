# Muse + HaksterAI setup — source map and activation (2026-12-12)

Muse Code 1.4.28 runs on the Lenovo (`10.0.0.210`, `/home/ghost/.local/bin/muse`). Its model already
points at the Dell relay (`endpoint_transport.base_url = http://10.0.0.131:11434/v1`). Muse is a closed,
stripped binary — there is no Muse source to copy. What we build is the capability around it, and it
already exists and is verified below.

## What we have (all on the Dell, mirrored in every `~/haksterAi*` tree on the Lenovo)

| File | Role |
|---|---|
| `scripts/muse-endpoint-proxy.cjs` | Serves `GET /muse-code/models` (locked catalog: `deepseek-v4.1-flash:cloud`, ctx 1048576) and `POST /muse-code/search` (keyless DuckDuckGo, lite fallback, 8 results, 60 s cache). Proxies `/v1/*` verbatim to Ollama. Listens `0.0.0.0:11500` → `127.0.0.1:11434`. |
| `scripts/scout-agent.cjs` | Headless agent: email (MCP client) + web search + scrape (ScraperAPI/Firecrawl pool, keyless DDG fallback), summarised on our relay lane. Read-only by default; never sends mail. |
| `server/src/agent/email-mcp-server.cjs` | MCP stdio server, tools: `email_status`, `email_folders`, `email_recent`, `email_search`, `email_read`, `email_send`. Thunderbird local store is the credential-free source; Gmail/IMAP are the live send paths. |
| `muse-plugins/haksterai-agents/` | Plugin bundle v1.1.0 — agents `deepseek`, `buffy`; skills `memory-banks`, `three-boxes`. |

Verified 2026-12-12 (real output, not a claim):

- Proxy on a temp port: `GET /muse-code/models` → catalog JSON for the locked model; `POST
  /muse-code/search {"query":"haksterai cli"}` → 8 results. Log: `[search] "haksterai cli" -> 8 result(s)`.
- Email: Thunderbird profile `nekk1a24.default-esr`, 17 folders, 9267.5 MB, recent INBOX messages read OK.
- Web search via scout-agent: `--q "linux kernel 6.12"` returned real hits (kernel.org, kernelnewbies…).
- Local Responses lane: `POST http://127.0.0.1:11434/v1/responses` → 200 (this is what Muse's chat uses).

## Path A — Muse runs on the Lenovo, LAN to the Dell (no public exposure)

1. Run the proxy on the Dell (`:11500`). It is **not running today** (`ss` shows only `:11434`).
   ```bash
   cd /home/ghost/haksterAi && nohup node scripts/muse-endpoint-proxy.cjs > logs/muse-proxy.log 2>&1 &
   ```
   (a pm2 entry would be a registry change — left to the owner)

2. Muse settings on the Lenovo (`~/.config/muse/settings.json` — **owner config, not edited by me**):
   - `endpoint_transport.base_url` → `http://10.0.0.131:11500/v1`
     (same relay behind it; this is the only base that answers `/muse-code/*`)
   - add to `mcpServers` for email:
     ```json
     "email": { "command": "/home/ghost/.nvm/versions/node/v24.14.0/bin/node",
                "args": ["/home/ghost/haksterAi/server/src/agent/email-mcp-server.cjs"] }
     ```
   - run Muse with `MUSE_ENABLE_WEB_TOOLS=1 MUSE_WEB_SEARCH_MODE=client` so its `web_search` tool
     uses `/muse-code/search`.

   **Caveat:** the Lenovo's own Thunderbird store is 18 MB (`mke197fp.default-esr`) — the real 9.2 GB
   mail store is on the Dell. Email from Muse-on-Lenovo reads the small local store, not the Dell's.

## Path B — point Muse at haksterai.com (public, per-key entitlement)

Today `https://haksterai.com/muse-code/models` returns the Astro catch-all HTML (200, not JSON) and
`POST /muse-code/search` is "Cannot POST" — Muse would break. What already exists publicly:
`/api/provider/v1/models` and `/api/provider/v1/chat/completions`, gated by `hkai_` provider key +
plan entitlement (`providerKeyContext` in `server/src/index.js:6258`); 401 without a key.

Missing for a real Muse endpoint on the site (all additive app-source work):
1. `GET /api/provider/muse-code/models` — same catalog the proxy serves, behind `providerKeyContext`.
2. `POST /api/provider/muse-code/search` — the proxy's DDG implementation behind the same gate.
3. Responses passthrough (`/v1/responses`) — Ollama serves it locally (200); the site 404s.

None of that changes the locked model/route/rate; it exposes the existing entitlement-gated lane with
the routes Muse requires. Needs the owner's go because it touches the public door.

## DeepSeek is pinned, not inherited (2026-12-12)

`HAKSTER_MODEL` is still exported as a GLM tag in this box's shell and env files, so nothing on the Muse
path reads it any more:

- `scripts/scout-agent.cjs` — `MODEL` is the literal `deepseek-v4.1-flash:cloud`; the shared env cannot
  move it. Verified with `HAKSTER_MODEL=glm-5.3:cloud` exported: the run reported
  `"model": "deepseek-v4.1-flash:cloud"`.
- `scripts/muse-endpoint-proxy.cjs` — a `POST /v1/*` JSON body naming any other model is rewritten to the
  locked wire model and logged (`model glm-5.3:cloud -> deepseek-v4.1-flash:cloud`). Verified end to end:
  a `glm-5.3:cloud` request was answered by `deepseek-v4.1-flash`. `GET /muse-code/models` still lists
  only the locked model.
- `server/src/modelDefaults.js` — already falls a GLM `HAKSTER_MODEL`/`DEFAULT_MODEL` through to the
  Ollama `claude` integration (`deepseek-v4.1-flash:cloud`), and `resolveStartupModel()` was re-run to
  confirm it.

No env file, model, route, provider order, rate or plan was changed.
