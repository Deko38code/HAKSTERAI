# WhatsApp gateway — ghost terminal agent

Talk to the haksterAI agent loop from WhatsApp. Direct messages go to the same
`POST /api/agent/run` endpoint the Telegram bots use, so the WhatsApp thread and
a web chat tab share one conversation store (`sessionId = wa:<jid>`), with the
server persisting both sides.

Transport is **Baileys 7.3.1** (pure WebSocket, no Chromium). `whatsapp-web.js`
would put a ~400 MB headless browser on a 4-core/7 GB Dell that is already under
memory pressure; Baileys costs ~50 MB.

## Pairing (one time, needs a phone)

```bash
cd /home/ghost/haksterAi/server/scripts/whatsapp-bridge
npm install
npm run pair -- --phone +1XXXXXXXXXX
```

It prints an 8-digit code. On the phone:

> WhatsApp → Settings → Linked devices → **Link a device** →
> *Link with phone number instead* → enter the code.

Credentials land in `~/.hakster/whatsapp-auth/` (mode 700). They are never in
this repo and never logged. `--pair` exits after linking; run the service mode
next.

## Running

```bash
npm start                                  # foreground
pm2 start bridge.js --name whatsapp-ghost  # supervised
```

`npm run doctor` reports pairing state, the bound owner JID, whether the agent
API key loaded (never its value), and live agent health — without connecting to
WhatsApp.

## Who it answers

**You only.** The first direct message binds the owner JID and writes it to
`~/.hakster/whatsapp-auth/owner.jid` (mode 600). Pin it explicitly with
`WA_OWNER_JID=15551234567@s.whatsapp.net` if you prefer it fixed up front.

Groups (`@g.us`), broadcast lists and `status@broadcast` are dropped before any
handler runs — the agent is never reachable from a group you happen to be in.

## Commands

| Message | Effect |
|---|---|
| `!ping` | liveness check |
| `!help` | command list |
| `!id` | this chat's JID |
| `!new` | fresh conversation thread (new session salt) |
| anything else | sent to the terminal agent |

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `WA_AUTH_DIR` | `~/.hakster/whatsapp-auth` | credential store |
| `WA_OWNER_JID` | first sender | the only number answered |
| `WA_AGENT_URL` | `http://127.0.0.1:3579` | haksterAI server |
| `WA_PROVIDER` / `WA_MODEL` | `ollama` / `DEFAULT_MODEL` | model lane |
| `WA_SESSION_PREFIX` | `wa` | session id prefix |
| `WA_LOG_LEVEL` | `warn` | pino level for Baileys |

The agent API key is read from `server/.env` (`HAKSTER_API_KEY`) at startup and
never printed.

## Behaviour notes

- One agent call in flight per chat; messages from the same number are queued in
  order, different numbers run concurrently.
- Duplicate webhook ids are dropped (last 500 kept).
- Replies are chunked at 3500 chars on line boundaries.
- The stream carries narration before each tool call; only the text after the
  last tool boundary is sent, falling back to the full stream if a run ends
  mid-tool. Same rule as `telegramBots.runAgent()`.
- Reconnects with exponential backoff (2s→30s). A `401 loggedOut` stops instead
  of looping, because reconnecting a revoked session only burns CPU.

## Caveats worth knowing

- Baileys is **unofficial** and outside WhatsApp's ToS. It breaks when WhatsApp
  changes the protocol; pin the version and update deliberately.
- Run it on a **separate number** from your personal one if you can.
- The bridge is a client, not a scheduler: nothing is sent unless you write first.
