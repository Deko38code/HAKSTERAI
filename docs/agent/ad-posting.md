# Ad posting lane — real posts, for the owner and for Muse

`scripts/ad-post` (installed as `~/bin/ad-post` on every box) is the one command that
posts a **real** ad through `server/src/adBots.js`. Nothing here simulates: every
`post` performs the platform API call and prints the platform's own post id. A
platform without a credential refuses and names the missing env var — it never
pretends to have posted (CLAUDE.md §10, §13).

## Commands

```bash
ad-post                                  # status: platforms, needs, counts, last run
ad-post products                         # haksterai, phantomide, rmt, flixchill
ad-post verify [telegram|meta-page|instagram]   # live API read (getMe / page / ig user)
ad-post log [N]                          # append-only ledger, newest first
ad-post post --platform telegram --product haksterai --yes
ad-post post --platform meta-page --text "..." --url https://... --yes
ad-post post --platform instagram --product phantomide --image https://... --yes
ad-post setup                            # what each platform still needs + token steps
```

Flags: `--force` re-posts inside the 12 h duplicate window (owner's word only),
`--composed` posts the text exactly as given, `--image URL` is required on Instagram.

`--yes` (or `AD_POST_APPROVED=1`) is mandatory: posting is an explicit owner act and
the module itself enforces `approved: true`.

## Where it runs

The module, state (`server/data/ad-bots.json`), ledger (`server/data/ad-bots-log.jsonl`)
and credentials (`server/.env`) live on the Dell. On any other box — including the
Lenovo, where Muse runs — the same command relays over ssh to the Dell
(`AD_POST_HOST`, default `ghost@10.0.0.131`), so one file works fleet-wide.

## Platform state

| Platform | Needs | State |
|---|---|---|
| `telegram` | `TELEGRAM_BOT_TOKEN_2`, `TELEGRAM_OWNER_CHAT` | **live** — @Haksteraibot, owner chat |
| `meta-page` | `META_PAGE_ID` + `META_PAGE_TOKEN` (a **Page** token with `pages_manage_posts`) | not credentialed |
| `instagram` | `IG_USER_ID` + `IG_ACCESS_TOKEN` (or the page token), public `imageUrl` | not credentialed |

Adding a credential is one command, no code change, no restart of this CLI:

```bash
/home/ghost/bin/secret-add META_PAGE_ID    --file /home/ghost/haksterAi/server/.env
/home/ghost/bin/secret-add META_PAGE_TOKEN --file /home/ghost/haksterAi/server/.env
ad-post verify meta-page        # must return ok:true and the page name before any post
```

Then the server picks the keys up on its next natural restart (§37/§45); the CLI
reads the env file directly and works immediately.

## The meta-agent chain — what Muse itself calls

Muse Code already carries this lane natively; it does not depend on `ad-post`:

```
Muse (Lenovo) → meta-ads MCP (~/ads-agent/meta-agent-mcp.mjs)
              → http://127.0.0.1:3579/api/meta-agent/*  (x-api-key, owner-gated)
              → server/src/metaAgent.js → 12 platforms
```

Measured 2026-12-14: the configured key answers **200** on `/status`, `/verify`,
`/health` and `/log`; `verify` reads `@Haksteraibot` ok; the lane has **906**
recorded runs and a 10-minute tick (`~/ads-agent/muse-post.sh` cron →
`poster.mjs`, with Muse driving it). Muse's tool names are `meta_agent_status`,
`meta_agent_verify`, `meta_agent_post`, `meta_agent_campaign`, `meta_agent_log`,
and the paid chain `meta_ads_plan` / `meta_ads_launch` / `meta_ads_activate` /
`meta_ads_pause` — launch creates everything **paused**, activate is the only
call that spends and it needs `confirm:true`.

**The MCP calls the server on the box it runs from.** The Dell's `:3579` is
loopback-only, so Muse does not reach the Dell; it reaches the Lenovo's own
server. A key added only on the Dell therefore does not make Muse able to post —
it must exist in `server/.env` on the Lenovo (add both for parity).

### Platform credentials (live reading, 2026-12-14)

| Platform | Keys still missing |
|---|---|
| `telegram` | — **live** |
| `meta-page` | `META_PAGE_TOKEN`, `META_PAGE_ID` |
| `instagram` | `IG_ACCESS_TOKEN` (or the page token), `IG_USER_ID` |
| `x` | `X_USER_ACCESS_TOKEN` |
| `linkedin` | `LINKEDIN_ACCESS_TOKEN`, `LINKEDIN_AUTHOR_URN` |
| `threads` | `THREADS_ACCESS_TOKEN`, `THREADS_USER_ID` |
| `mastodon` | `MASTODON_INSTANCE`, `MASTODON_TOKEN` |
| `discord` | `DISCORD_WEBHOOK_URL` (a webhook is the whole credential) |
| `reddit` | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD`, `REDDIT_SUBREDDIT` |
| `pinterest` | `PINTEREST_ACCESS_TOKEN`, `PINTEREST_BOARD_ID` |
| `tiktok` | `TIKTOK_ACCESS_TOKEN` |
| `youtube` | `YOUTUBE_ACCESS_TOKEN` |
| paid Meta ads | `META_MARKETING_TOKEN` (`ads_management`), `META_AD_ACCOUNT_ID` (`act_…`) |

`~/bin/meta-ads-check` (source `scripts/meta-ads-check`) prints this per box
read-only, over ssh where needed, and never prints a value.

## Rules that stay

- A missing credential is reported, never worked around (§13).
- A real post is a public act: `--yes` only when the owner asked for that post.
- Duplicate creative is refused for 12 h; `--force` only on the owner's say.
- Tokens are never printed, logged, or written to state (§9, §23, §31).
- The scheduler (`POST /api/ad-bots/settings` → start) is separate and stays off unless
  the owner enables it.
