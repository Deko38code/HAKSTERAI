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

---

## 2026-12-05 — BTC infrastructure: the qubit layer (real quantum simulator)

**time_utc:** 2026-12-04T18:24:21Z → 2026-12-04T18:25:54Z
**minutes:** 2
**timeBasis:** first file write (`scripts/btc-qubit.cjs` mtime) → last verified action (standby
`:3581` answering 403 on both new routes, banks verified equal at 689 entries), spanning commit
`8453ed7`. The design, the IQFT convention hunt and the RNG fix happened inside that window; no
unstamped earlier work is claimed.

**Item:** Added the qubit half of our Bitcoin quantum work — the crypto half already existed.
- `server/src/btcQubit.js` — exact statevector simulator (cap 20 qubits), H/X/Y/Z/S/T/phase, CNOT,
  CZ, SWAP, controlled phase, splitmix32-seeded measurement. Runs **Shor end to end** (H layer →
  modular-exponentiation oracle as a unitary permutation → inverse-QFT gate circuit → measurement →
  continued fractions → gcd): 15→3×5, 21→3×7, 35→5×7, 77→7×11. Runs **Grover** at every bit size
  3–12. Reports a shared factor as `classical-gcd`, and a probabilistic miss as `ok:false` with the
  period and the reason — never a fabricated factor.
- `server/src/btcQubit.js` — secp256k1 resource model: published logical counts (Roetteler et al.
  2017: 2,330 logical qubits, 1.26×10¹¹ Toffoli) with the surface-code factor labelled an
  **assumption**, runtime `null` unless a gate time is supplied. Q-Day readiness folded from the
  measured address audit: EXPOSED / UNMEASURED / WATCH / BASELINE. Stated protection fact: Bitcoin
  mainnet has **no active post-quantum signature scheme** (P2QRH/BIP-360 is a proposal).
- `server/src/index.js` — `GET /api/admin/btc/qubit`, `POST /api/admin/btc/qubit/run`, both
  `requireOwnerForbidden` (403 for anyone not the owner; no public payload names a balance).
- `scripts/btc-qubit.cjs` — operator CLI: `status | model | shor | grover | qday [--offline]`.
- `server/__smoke__/btc-qubit-probe.mjs` — **44/44** pass (Bell, X, H·Z·H, T phase, norm, qubit cap,
  IQFT circuit vs. the ideal unitary at t=2…6, Shor factorisations + honest miss + bounds +
  determinism, Grover across bit sizes, model arithmetic/labels/runtime-null, every Q-Day verdict).
- `docs/btc-qubit.md` — what runs vs. what is only a model.

**Two real defects found by the probe, not assumed:** the first inverse-QFT circuit differed from
the ideal unitary by ~0.4–0.5 (fixed to the convention that matches at 2.36e-16), and xorshift32's
first output for small seeds sat at ≈0.0026 so Grover sampled the distribution tail (fixed by
switching to splitmix32).

**Verified:** probe 44/44; prior quantum-key probe 41/41 still green; `node --check` clean;
post-commit hook pushed `8453ed7` and completed the §41 sync (`banks: both boxes verified equal
(689 entries)`, standby door 200 on `http://10.0.0.210:3581`); standby runs server build
`2026-12-04T18:25:21`, `stale:false`, `pending:0`, and answers **403** (route present, gated) on
both new endpoints.

**Pending:** the primary keeps its running code until its next natural restart (§45) — both new
routes there are pending, `pending: 9`, `holdReason: live request open`, `cliAttached: true`. No
restart was forced.

**Downtime:** none. **Deletions:** none.
