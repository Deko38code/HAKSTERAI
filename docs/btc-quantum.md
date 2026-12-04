# Bitcoin + quantum — what we added and why

Added 2026-12-05 at the owner's direction ("add quantum to our btc infrastructure").

## What quantum actually threatens in Bitcoin

| Claim | Reality |
|---|---|
| "Quantum mines Bitcoin" | No. Grover gives a quadratic speed-up on hashing; difficulty retargets. No CRQC mines blocks. |
| "Quantum breaks the network" | No. Consensus, signatures of *new* spends and block hashes are fine at current sizes. |
| "Quantum steals coins" | **Yes — Shor's algorithm against ECDSA (secp256k1), but only where a public key is visible.** |

A public key becomes visible when:

1. **A legacy/P2PKH or P2WPKH address is spent from** — the spending input reveals the full key.
   Any remaining balance on that address is then exposed.
2. **A Taproot (P2TR, `bc1p…`) output exists at all** — the x-only key is in the output itself,
   exposed *before* the first spend. Worst case.
3. **An address is reused** — every spend re-exposes the key and links every payment.

A fresh, never-spent P2PKH/P2WPKH address publishes only a hash160. It is safe until the first
spend — and that spend is the moment to move everything, not just part of it.

Symmetric crypto is fine: AES-256 under Grover is still ~128-bit.

## What this module does

`server/src/btcQuantum.js`

**Audit (read-only)** — takes our real receive addresses (invoice ledger + every address derived
from the on-chain xpub/cursor when configured), asks mempool.space for their spend history, and
classifies each one:

| level | meaning |
|---|---|
| `critical` | key visible **and** balance > 0 — move it now |
| `exposed-empty` | key visible, no balance — never reuse |
| `watch` | reused address (privacy + repeat exposure) |
| `clean` | key unpublished; safe until first spend |
| `unknown` | not measured (offline / explorer error) — never reported as safe |

**Protect (FIPS 203/204/205, native Node 24, no dependencies)**

- `hybridEncrypt` / `hybridDecrypt` — ML-KEM-768 + HKDF-SHA256 + AES-256-GCM, envelope `HQ1|…`.
  Wrong key, tampered KEM ciphertext, tampered ciphertext/tag all fail closed.
- `sealFile(path)` — writes `path.qp` (mode 600); the original is never modified.
- `sign` / `verify` — ML-DSA-65 signatures for trade, payout and audit records; SLH-DSA
  (`slh-dsa-sha2-128s`) available as a conservative hash-based fallback.

Keys live in `server/data/quantum-keys/` (dir 700, files 600, gitignored with `server/data/`).
No private key is ever printed, returned by `status()`, or put in a response.

## Operator use

```bash
node scripts/btc-quantum.cjs status
node scripts/btc-quantum.cjs keys                # provision ML-KEM + ML-DSA keys once
node scripts/btc-quantum.cjs audit [--offline] [--limit N]
node scripts/btc-quantum.cjs seal  <file>        # -> <file>.qp
node scripts/btc-quantum.cjs sign  <file>        # -> <file>.mldsa.json
node scripts/btc-quantum.cjs verify <file> <sig.json>
```

Owner-only HTTP surface (behind `requireOwnerForbidden`, §34):

- `GET  /api/admin/btc/quantum?offline=1&limit=10` — audit + readiness + recommendations
- `POST /api/admin/btc/quantum/keys` — provision the keypair (additive)

Both return **401/403** to anyone who is not the owner. A public payload never names our
addresses, balances or key fingerprints.

## The honest limits

- The audit is only as good as the explorer. An address it could not read is `unknown`, and the
  recommendation says so.
- Provisioning keys protects **our** secrets and records. It does not change how Bitcoin addresses
  work — no wallet can make an exposed secp256k1 key safe again. The fix is rotation: fresh address,
  one invoice, move funds at the first spend.
- Signing trade records proves they were not altered later; it does not make an exchange hold coins
  safely — that remains the venue's risk.
