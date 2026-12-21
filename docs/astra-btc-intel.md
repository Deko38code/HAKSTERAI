# Astra BTC trading family — intel source for agents

Collector: `scripts/astra-intel.cjs` (read-only, public pages + public client bundles).

```
node scripts/astra-intel.cjs             # scrape, verify every claim probe, write the pack
node scripts/astra-intel.cjs --dry-run   # print only
node scripts/astra-intel.cjs --json      # machine output
```

## What it writes

| path | contents |
|---|---|
| `outputs/astra-btc-<date>.md` | Dossier: comparison table, per-product facts, red flags, cross-family findings, strategy playbook |
| `server/data/btc-harvest/astra-bots.json` | Canonical machine pack — `{ products[], playbook[], notes[], caveats }` |
| `server/data/btc-harvest/items.jsonl` | `kind:"astra-product"` + `kind:"astra-playbook"` lines. Previous `source:"astra"` lines are replaced each run, so the file stays bounded |
| `server/data/btc-harvest/runs.jsonl` | One run record, same shape the BTC harvest uses |

## The five products

Five unrelated products share the "Astra" name: `astra-bot.tech` (vendor-hosted grid bot),
`astrai.fun` (Chrome-extension bot), `app.astra-bot.tech` (signal service, explicitly not a bot),
`astra.ecloudbridge.com` (self-hosted ccxt bot), `astra-ten-eta.vercel.app` (SMC analytics).
No shared ownership, repo, or infrastructure could be verified.

## How to use it

- `performanceClaims` are **vendor marketing**, never features. None of these numbers is a backtest we ran.
- `playbook` is the reusable part: trend trigger, market structure, liquidity, grid bounds, momentum, DCA,
  risk envelope, AI-layer separation, auditability. The martingale entry is flagged as a trap, not a technique.
- Best architecture to copy is eCloudBridge's: local execution, trade-only keys, code-enforced caps, audit log.
- Claim probes are re-checked on every run; a phrase that disappears from its page renders ❌ rather than
  being silently trusted.

Related: `scripts/btc-harvest.cjs` (chain/airdrop/bounty scan), `server/data/btc-bots-list.json` (miniapps BTC bot index).
