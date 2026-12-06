# The qubit layer — what actually runs, and what is only a model

Owner (2026-12-05): *"add quantum to our btc infrastructure — qbit"*.

`server/src/btcQuantum.js` is the **cryptography** half of our Bitcoin quantum work:
FIPS 203 ML-KEM-768 envelopes, FIPS 204 ML-DSA-65 signatures and a real address
exposure audit. `server/src/btcQubit.js` is the **qubit** half: it runs quantum
mechanics and answers the question the crypto layer cannot — how far away is the
machine that breaks secp256k1?

Everything below is stated in the same terms the code uses. Nothing is dressed up
as a measurement that was not measured.

## 1. What runs (real, every call)

An exact **statevector simulator** over `n` qubits (cap **20**), amplitudes held as
two `Float64Array`s:

- single-qubit gates: `H`, `X`, `Y`, `Z`, `S`, `T`, arbitrary phase
- two-qubit gates: `CNOT`, `CZ`, `SWAP`, controlled phase
- measurement by |amplitude|² with a deterministic **splitmix32** seed

### Shor's algorithm, end to end

1. Hadamard layer on the precision register (`t` qubits).
2. Oracle `|x⟩|y⟩ → |x⟩|y + aˣ mod N⟩`, built from a classical table and applied as
   a unitary permutation.
3. The **inverse-QFT gate circuit** on the precision register.
4. Measurement, continued fractions to recover the period `r`, then the gcd step.

Verified answers: **15 → 3×5** (period 4), **21 → 3×7** (period 6), **35 → 5×7**
(period 12), **77 → 7×11** (period 30), **91 → 7×13**, **143 → 11×13**.

Bounds: `3 ≤ N ≤ 255`, ≤ 20 qubits, 16 samples.

A run that recovers a period but lands on a trivial factor returns `ok: false`
with the period and the reason — never a fabricated factorisation. That is real
behaviour: for `N=21, a=5` the period is 6 and `5³ ≡ −1 (mod 21)`, so this base
cannot split 21; a different base can. If `gcd(a, N) > 1`, the result says
`method: "classical-gcd"` — that shortcut is not claimed as a quantum result.

### Grover's search

Uniform superposition, oracle sign-flip, inversion about the mean,
`round(π/4·√N)` iterations, measurement. Succeeds at every bit size 3–12
(e.g. 8 qubits / 256 items → target found with p ≈ 0.986 in 13 queries).

## 2. What is a model (and says so)

The secp256k1 resource estimate is **not** measured hardware:

| Field | Value | Kind |
|---|---|---|
| Logical qubits | 2,330 | published — Roetteler, Naehrig, Svore & Lauter (2017), 256-bit prime-field curve |
| Toffoli gates | 1.26 × 10¹¹ | published, same source |
| Physical qubits | logical × 2·d² | **assumption**: surface code, data + measure per logical qubit |
| Runtime | `null` unless a gate time is supplied | never estimated without one |

At code distance d=27 that is 2·27² = 1,458 physical per logical → ≈ 3.4 M physical
qubits. The multiplier is a scaling assumption shown in the output, not an
observed machine. Rows are given for d = 17 / 27 / 37 so the sensitivity is visible.

## 3. Q-Day readiness

Folded from the **measured** audit (`btcQuantum.auditAddresses`), never invented:

| Verdict | When |
|---|---|
| `EXPOSED` | funds sit on addresses whose public key is already on-chain (spent, or taproot) |
| `UNMEASURED` | some address could not be read — unknown, not safe |
| `WATCH` | taproot or reused addresses present |
| `BASELINE` | no exposed or reused address found; every key is unpublished until its first spend |

The standing protection fact: **Bitcoin mainnet has no active post-quantum
signature scheme**. P2QRH (BIP-360) is a proposal, not activated, so no address is
post-quantum protected today. The mitigation is exposure control, not a claim of
protection: one fresh P2WPKH address per invoice, sweep spent addresses, avoid
taproot for long-term cold storage until a PQ signature scheme activates, and keep
the xpub sealed under `btcQuantum.hybridEncrypt`.

## 4. Surfaces

Owner-only (`requireOwnerForbidden`, §34 — no public payload names our balances):

- `GET  /api/admin/btc/qubit` — simulator capabilities, resource model, Q-Day verdict
- `POST /api/admin/btc/qubit/run` — `{algorithm:"shor", N, a}` or `{algorithm:"grover", bits, target}`

Operator CLI:

```
node scripts/btc-qubit.cjs status
node scripts/btc-qubit.cjs model
node scripts/btc-qubit.cjs shor 15 7
node scripts/btc-qubit.cjs grover 8 200
node scripts/btc-qubit.cjs qday [--offline]
```

Probe: `node server/__smoke__/btc-qubit-probe.mjs` — 44 checks: gate correctness
(Bell, X, H·Z·H, T phase, norm), the IQFT circuit against the ideal unitary at
t = 2…6, Shor's factorisations and honest misses and bounds, Grover across bit
sizes, the model's arithmetic and labels, and every Q-Day verdict.

## 7. `puzzle` — quantum vs classical cost on the funded addresses (2026-12-06)

```bash
node scripts/btc-qubit.cjs puzzle [--top N]   # reads server/data/btc-harvest/items.jsonl
node scripts/btc-qubit.cjs puzzle --json
```

For every funded puzzle address it prints the search-space width and both attack costs in log2,
straight from the puzzle number:

- **Classical (Pollard kangaroo):** ~2^((n−1)/2) group operations — the method that actually solved
  puzzle #66. This is the only practical path.
- **Grover:** ~(π/4)·2^((n−1)/2) oracle calls, needing at least the n-bit key register in logical
  qubits (EC-add ancillas on top). Our simulator caps at 20 qubits, so it reaches nothing funded.
- **Shor:** reported `no` for every funded address. These are **unspent P2PKH** outputs: on-chain
  there is only hash160(pubkey), not the public key. Shor needs the public key, so it cannot be
  pointed at a funded puzzle address at all. The only attack is key-space search.

The verdict column states the gap plainly: e.g. #71 is 51 qubits over the cap, #160 is 140 over.
Nothing here fabricates a measurement; every figure is derived from the puzzle number and the
published secp256k1 logical-qubit count already in `surfaceCodeModel()`.
