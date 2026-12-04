# haksterai.com — work record, 2026-12-05

Append-only record (§20 / §59 / §60). One project only (§16).

---

## 1. Post-quantum layer for the BTC infrastructure — ADD-ON

**Requested:** "add quantum to our btc infrastructure".

**Files:**
- `server/src/btcQuantum.js` (new) — address exposure audit + FIPS 203/204/205 primitives
- `server/__smoke__/btc-quantum-probe.mjs` (new) — 41 checks
- `scripts/btc-quantum.cjs` (new) — `status|keys|audit|seal|sign|verify`
- `server/src/index.js` — owner-only `GET /api/admin/btc/quantum`, `POST /api/admin/btc/quantum/keys`
- `docs/btc-quantum.md` (new) — what quantum does and does not threaten

**What it does:**
- Audits real receive addresses (invoice ledger + xpub/cursor derivation) and classifies each as
  `critical` / `exposed-empty` / `watch` / `clean` / `unknown`; an unread address is never reported
  as safe. Risk is ECDSA key visibility (spent P2PKH/P2WPKH, any Taproot output, reuse) — not mining.
- Protects with ML-KEM-768 hybrid envelopes (HKDF-SHA256 + AES-256-GCM) and ML-DSA-65 signatures,
  SLH-DSA fallback; native Node 24, no dependencies.
- Keys at `server/data/quantum-keys/` (dir 700, files 600, gitignored); status exposes fingerprints.

**Verified:**
- `node --check` clean on all three files.
- Probe **41/41** — round-trip, tamper rejection (ciphertext / KEM ciphertext / tag / prefix), ML-DSA
  verify + tamper + wrong-key, key file 600 in a 700 dir, no private material in `status()`,
  classification of every level, audit totals, offline audit never "clean", wallet derivation against
  the BIP84 vector, xpub never echoed.
- CLI exercised end to end in a temp dir: seal (mode 600), sign, verify `rc=0`, tampered verify `rc=1`.
- Live audit (read-only): 1 invoice, 0 on-chain addresses — reported honestly as "no receive
  addresses in the ledger yet".
- Committed `1ccc2f8`, secret scan clean, staged by filename. Post-commit push published
  `origin/main = 1ccc2f8`.

**Build:** no widget build (server-side module, not a static site change).

**time_utc:** 2026-12-04T18:17:22Z → 2026-12-04T18:19:25Z
**minutes:** 2
**timeBasis:** first file write (`server/src/btcQuantum.js` mtime) → last verified action (two-box
sync completed, commit `1ccc2f8` on the standby). Earlier read-only inspection and the probe
exercises that preceded the first write carry no machine stamp, so they are not counted — the true
session was longer than the recorded figure.

**Pending:** the live server keeps its running code until its next natural restart (§45): both new
routes are pending, `pending: 8`, `holdReason: live request open`, `cliAttached: true`. The standby
has the tree (Node 24.14.0) but no key files — each box provisions its own unless the owner decides
to copy `server/data/quantum-keys/` across.

**Downtime:** none. **Deletions:** none.
