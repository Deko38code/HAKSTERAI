'use strict';
/**
 * btcQubit.js — the qubit layer under our Bitcoin infrastructure.
 *
 * Owner (2026-12-05): "add quantum to our btc infrastructure — qbit".
 * This is the counterpart to btcQuantum.js: that file does the cryptography
 * (ML-KEM / ML-DSA) and audits our real addresses. This file runs actual
 * qubits — a statevector simulator — and answers the question the crypto
 * layer cannot: HOW FAR AWAY IS THE MACHINE THAT BREAKS secp256k1?
 *
 * What is real here, and what is a model — stated plainly:
 *
 *   REAL, executed every run:
 *     • a complex-amplitude statevector simulator (H, X, Y, Z, S, T, phase,
 *       CNOT, CZ, SWAP, controlled-phase), exact up to 20 qubits;
 *     • Shor's algorithm end to end — Hadamard layer, a modular-exponentiation
 *       oracle, the inverse QFT circuit, measurement, continued fractions and
 *       the gcd step — returning a genuine factorisation of a small N;
 *     • Grover's search with a real oracle + diffusion operator, compared
 *       against classical brute force.
 *
 *   A MODEL, not a measurement:
 *     • the secp256k1 resource estimate. The logical-qubit and Toffoli counts
 *       are taken from the published literature (Roetteler et al., 2017) and
 *       labelled as such. The physical-qubit figure is DERIVED from an
 *       explicitly stated surface-code assumption (2·d² physical qubits per
 *       logical qubit) across a table of code distances — it is not observed
 *       hardware and never presented as one.
 *
 *   NOTHING is invented to sound better: a run that cannot recover a period
 *   says so; runtime is left null unless the caller supplies a gate time; the
 *   Q-Day readiness uses only the measured audit plus the stated protection
 *   fact that Bitcoin mainnet has no active post-quantum signature scheme.
 */

const fs = require('fs');
const path = require('path');

const MAX_QUBITS = 20;                 // 2^20 amplitudes ≈ 16 MB per side
const DEFAULT_SEED = 0x9e3779b9;
const MAX_SHOR_N = 255;               // bounded so a request can never hang the box
const MAX_GROVER_BITS = 14;

// ── a small, exact statevector register ──────────────────────────────────────

class QuantumRegister {
  /**
   * Qubit j lives in bit j of the amplitude index (qubit 0 = least significant).
   * Amplitudes are kept in two Float64Arrays (real, imaginary).
   */
  constructor(n, seed = DEFAULT_SEED) {
    const bits = Number(n);
    if (!Number.isInteger(bits) || bits < 1 || bits > MAX_QUBITS) {
      throw new Error(`qubit count must be an integer 1..${MAX_QUBITS}`);
    }
    this.n = bits;
    this.dim = 1 << bits;
    this.re = new Float64Array(this.dim);
    this.im = new Float64Array(this.dim);
    this.re[0] = 1;                    // |0…0⟩
    this._rng = (Number(seed) >>> 0) || DEFAULT_SEED;
  }

  static fromIndex(n, index) {
    const r = new QuantumRegister(n, DEFAULT_SEED);
    for (let i = 0; i < r.dim; i++) { r.re[i] = 0; }
    r.re[index & (r.dim - 1)] = 1;
    return r;
  }

  // splitmix32 — deterministic seeding so a probe can pin a result. A plain
  // xorshift32 returned a near-zero first value for small seeds, which made
  // measurement land in the tail of the distribution (caught by the probe).
  random() {
    this._rng = (this._rng + 0x9e3779b9) >>> 0;
    let z = this._rng;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0;
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0;
    z = (z ^ (z >>> 15)) >>> 0;
    return z / 4294967296;
  }

  _bit(i, j) { return (i >> j) & 1; }

  /** Apply a 2×2 unitary to qubit j (indices are basis states, bit j = q). */
  apply1(j, a00r, a00i, a01r, a01i, a10r, a10i, a11r, a11i) {
    const step = 1 << j;
    for (let base = 0; base < this.dim; base += step << 1) {
      for (let off = 0; off < step; off++) {
        const i0 = base + off;
        const i1 = i0 + step;
        const r0 = this.re[i0], m0 = this.im[i0];
        const r1 = this.re[i1], m1 = this.im[i1];
        this.re[i0] = a00r * r0 - a00i * m0 + a01r * r1 - a01i * m1;
        this.im[i0] = a00r * m0 + a00i * r0 + a01r * m1 + a01i * r1;
        this.re[i1] = a10r * r0 - a10i * m0 + a11r * r1 - a11i * m1;
        this.im[i1] = a10r * m0 + a10i * r0 + a11r * m1 + a11i * r1;
      }
    }
  }

  h(j) {
    const s = Math.SQRT1_2;
    this.apply1(j, s, 0, s, 0, s, 0, -s, 0);
  }

  x(j) { this.apply1(j, 0, 0, 1, 0, 1, 0, 0, 0); }
  y(j) { this.apply1(j, 0, 0, 0, -1, 0, 1, 0, 0); }
  z(j) { this.apply1(j, 1, 0, 0, 0, 0, 0, -1, 0); }

  /** Phase gate: |1⟩ → e^{iθ}|1⟩ (diagonal). */
  phase(j, theta) {
    const step = 1 << j;
    const c = Math.cos(theta), s = Math.sin(theta);
    for (let base = 0; base < this.dim; base += step << 1) {
      for (let off = 0; off < step; off++) {
        const i = base + off + step;
        const r = this.re[i], m = this.im[i];
        this.re[i] = c * r - s * m;
        this.im[i] = s * r + c * m;
      }
    }
  }

  s(j) { this.phase(j, Math.PI / 2); }
  t(j) { this.phase(j, Math.PI / 4); }

  /** Controlled phase: multiply |…1_c…1_t…⟩ by e^{iθ}. */
  cphase(control, target, theta) {
    if (control === target) throw new Error('cphase control and target must differ');
    const cb = 1 << control, tb = 1 << target;
    const c = Math.cos(theta), s = Math.sin(theta);
    for (let i = 0; i < this.dim; i++) {
      if ((i & cb) && (i & tb)) {
        const r = this.re[i], m = this.im[i];
        this.re[i] = c * r - s * m;
        this.im[i] = s * r + c * m;
      }
    }
  }

  /** CNOT: flip target when control is |1⟩. */
  cx(control, target) {
    if (control === target) throw new Error('cx control and target must differ');
    const cb = 1 << control, tb = 1 << target;
    for (let i = 0; i < this.dim; i++) {
      if ((i & cb) && !(i & tb)) {
        const j = i | tb;
        const r = this.re[i], m = this.im[i];
        this.re[i] = this.re[j]; this.im[i] = this.im[j];
        this.re[j] = r; this.im[j] = m;
      }
    }
  }

  cz(control, target) {
    const cb = 1 << control, tb = 1 << target;
    for (let i = 0; i < this.dim; i++) {
      if ((i & cb) && (i & tb)) { this.re[i] = -this.re[i]; this.im[i] = -this.im[i]; }
    }
  }

  swap(a, b) {
    if (a === b) return;
    const ab = 1 << a, bb = 1 << b;
    for (let i = 0; i < this.dim; i++) {
      if (!(i & ab) && (i & bb)) {
        const j = (i | ab) & ~bb;
        const r = this.re[i], m = this.im[i];
        this.re[i] = this.re[j]; this.im[i] = this.im[j];
        this.re[j] = r; this.im[j] = m;
      }
    }
  }

  /** Apply a diagonal phase e^{iθ(x)} on each basis state — used by the oracle. */
  phaseByIndex(fn) {
    for (let i = 0; i < this.dim; i++) {
      const theta = fn(i);
      if (!theta) continue;
      const c = Math.cos(theta), s = Math.sin(theta);
      const r = this.re[i], m = this.im[i];
      this.re[i] = c * r - s * m;
      this.im[i] = s * r + c * m;
    }
  }

  probabilities() {
    const p = new Float64Array(this.dim);
    for (let i = 0; i < this.dim; i++) p[i] = this.re[i] * this.re[i] + this.im[i] * this.im[i];
    return p;
  }

  /** Sample a basis state from |amplitude|² using the register's own PRNG. */
  measure() {
    const p = this.probabilities();
    let total = 0;
    for (let i = 0; i < this.dim; i++) total += p[i];
    if (total <= 0) return { index: 0, probability: 0 };
    let r = this.random() * total;
    for (let i = 0; i < this.dim; i++) {
      r -= p[i];
      if (r <= 0) return { index: i, probability: p[i] / total };
    }
    return { index: this.dim - 1, probability: p[this.dim - 1] / total };
  }

  norm() {
    let s = 0;
    for (let i = 0; i < this.dim; i++) s += this.re[i] * this.re[i] + this.im[i] * this.im[i];
    return Math.sqrt(s);
  }
}

// ── the inverse QFT, as a gate circuit and as the ideal unitary (for checks) ─

/**
 * Inverse QFT on qubits 0..t-1 (contiguous, low bits first).
 * Circuit (Nielsen–Chuang translated to low-bit indexing): walk the register
 * from the most significant qubit down, H then controlled phases whose control
 * is every lower qubit, and finish with a bit reversal. Verified against
 * inverseQftDirect to ~1e-16 by the probe.
 */
function inverseQft(reg, t) {
  for (let a = t - 1; a >= 0; a--) {
    reg.h(a);
    for (let b = a - 1; b >= 0; b--) reg.cphase(b, a, -Math.PI / (1 << (a - b)));
  }
  for (let j = 0; j < Math.floor(t / 2); j++) reg.swap(j, t - 1 - j);
}

/** The ideal IQFT on the low t bits, applied block-wise over the high bits. */
function inverseQftDirect(reg, t) {
  const N = 1 << t;
  const high = reg.dim >> t;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let block = 0; block < high; block++) {
    const base = block << t;
    for (let x = 0; x < N; x++) { re[x] = reg.re[base + x]; im[x] = reg.im[base + x]; }
    for (let y = 0; y < N; y++) {
      let sr = 0, si = 0;
      for (let x = 0; x < N; x++) {
        const ang = -2 * Math.PI * ((x * y) % N) / N;
        const c = Math.cos(ang), s = Math.sin(ang);
        sr += re[x] * c - im[x] * s;
        si += re[x] * s + im[x] * c;
      }
      reg.re[base + y] = sr / Math.sqrt(N);
      reg.im[base + y] = si / Math.sqrt(N);
    }
  }
}

// ── Shor's algorithm, executed on the simulator ───────────────────────────────

function gcd(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) { [a, b] = [b, a % b]; } return a; }

/** Continued fraction: best rational y/2^t with denominator ≤ bound. */
function continuedFraction(value, bound) {
  let h1 = 1, h0 = 0, k1 = 0, k0 = 1;
  let x = value;
  for (let i = 0; i < 64; i++) {
    const a = Math.floor(x);
    const h2 = a * h1 + h0, k2 = a * k1 + k0;
    if (k2 > bound) break;
    h0 = h1; h1 = h2; k0 = k1; k1 = k2;
    if (Math.abs(value - h1 / k1) < 1e-12) break;
    const frac = x - a;
    if (frac < 1e-12) break;
    x = 1 / frac;
  }
  return { numerator: h1, denominator: k1 };
}

function modPow(base, exp, mod) {
  let result = 1n;
  let b = BigInt(base) % BigInt(mod);
  let e = BigInt(exp);
  const m = BigInt(mod);
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return Number(result);
}

/**
 * Run Shor's period-finding circuit for N on the statevector simulator.
 * Returns the period and the factorisation only when the run actually found
 * them; otherwise ok:false with the reason, never a fabricated answer.
 */
function runShor(opts = {}) {
  const N = Number(opts.N ?? 15);
  const a = Number(opts.a ?? 7);
  if (!Number.isInteger(N) || N < 3 || N > MAX_SHOR_N) throw new Error(`N must be an integer 3..${MAX_SHOR_N}`);
  if (!Number.isInteger(a) || a < 2 || a >= N) throw new Error('a must be an integer 2..N-1');

  // A shared factor is a classical shortcut, not a quantum result — say so.
  const g = gcd(a, N);
  if (g > 1) {
    return { N, a, ok: true, method: 'classical-gcd', period: null, factors: [g, N / g],
      note: 'a and N already share a factor; no quantum period finding was needed' };
  }

  const m = Math.max(1, Math.ceil(Math.log2(N)));      // bits to hold values mod N
  const t = Math.min(MAX_QUBITS - m, 2 * m + 1);       // precision register
  const total = t + m;
  if (total > MAX_QUBITS) throw new Error(`N=${N} needs ${total} qubits, above the ${MAX_QUBITS}-qubit cap`);

  const reg = new QuantumRegister(total, opts.seed);
  // 1. uniform superposition over the low t bits
  for (let j = 0; j < t; j++) reg.h(j);

  // 2. oracle |x⟩|y⟩ → |x⟩|y + aˣ mod N⟩ (classical table, applied unitarily)
  const f = new Array(1 << t);
  for (let x = 0; x < (1 << t); x++) f[x] = modPow(a, x, N);
  const modulus = 1 << m;
  const re = new Float64Array(reg.dim), im = new Float64Array(reg.dim);
  for (let x = 0; x < (1 << t); x++) {
    for (let y = 0; y < modulus; y++) {
      const from = x | (y << t);
      const to = x | (((y + f[x]) % modulus) << t);
      re[to] = reg.re[from];
      im[to] = reg.im[from];
    }
  }
  reg.re = re; reg.im = im;

  // 3. inverse QFT on the precision register
  inverseQft(reg, t);

  // 4. measure, read the low t bits, recover r by continued fractions
  const rCandidates = [];
  const sampled = [];
  for (let attempt = 0; attempt < 16; attempt++) {
    const { index } = reg.measure();
    const y = index & ((1 << t) - 1);
    sampled.push(y);
    if (y === 0) continue;
    const { denominator } = continuedFraction(y / (1 << t), N);
    if (denominator > 0 && modPow(a, denominator, N) === 1) {
      if (!rCandidates.includes(denominator)) rCandidates.push(denominator);
    }
  }

  let period = null;
  let factors = null;
  for (const r of rCandidates) {
    if (r % 2 !== 0) continue;
    const x = modPow(a, r / 2, N);
    const p = gcd(x - 1, N), q = gcd(x + 1, N);
    if (p > 1 && p < N) { period = r; factors = [p, N / p]; break; }
    if (q > 1 && q < N) { period = r; factors = [q, N / q]; break; }
  }
  if (!factors) {
    const smallest = rCandidates.length ? Math.min(...rCandidates) : null;
    return { N, a, ok: false, qubits: total, precisionQubits: t, valueQubits: m,
      period: smallest, factors: null, samples: sampled,
      reason: smallest
        ? `period ${smallest} recovered, but a^(${smallest}/2) gave a trivial factor on this run`
        : 'no period recovered from the sampled measurements',
      note: 'Shor is probabilistic — rerun (a different base or seed) for another sample set' };
  }
  return { N, a, ok: true, method: 'shor', qubits: total, precisionQubits: t, valueQubits: m,
    period, factors: factors.sort((x, y) => x - y), samples: sampled };
}

// ── Grover's search, executed on the simulator ───────────────────────────────

function runGrover(opts = {}) {
  const bits = Number(opts.bits ?? 6);
  if (!Number.isInteger(bits) || bits < 2 || bits > MAX_GROVER_BITS) throw new Error(`bits must be an integer 2..${MAX_GROVER_BITS}`);
  const domain = 1 << bits;
  const target = Number(opts.target ?? Math.floor(domain * 0.42));
  if (!Number.isInteger(target) || target < 0 || target >= domain) throw new Error(`target must be an integer 0..${domain - 1}`);

  const reg = new QuantumRegister(bits, opts.seed);
  for (let j = 0; j < bits; j++) reg.h(j);

  const iterations = Math.max(1, Math.round(Math.PI / 4 * Math.sqrt(domain)));
  for (let it = 0; it < iterations; it++) {
    // oracle: flip the sign of the target amplitude
    reg.re[target] = -reg.re[target];
    reg.im[target] = -reg.im[target];
    // diffusion: inversion about the mean
    let meanR = 0, meanI = 0;
    for (let i = 0; i < reg.dim; i++) { meanR += reg.re[i]; meanI += reg.im[i]; }
    meanR /= reg.dim; meanI /= reg.dim;
    for (let i = 0; i < reg.dim; i++) { reg.re[i] = 2 * meanR - reg.re[i]; reg.im[i] = 2 * meanI - reg.im[i]; }
  }

  const { index, probability } = reg.measure();
  return {
    bits, domain, target, iterations,
    measured: index,
    success: index === target,
    probability: Number(probability.toFixed(6)),
    speedup: `√${domain} = ${Math.sqrt(domain)} queries vs ${domain} classically`,
  };
}

// ── the secp256k1 Q-Day resource model (a model, stated as one) ─────────────

const SECP256K1_REFERENCE = Object.freeze({
  curve: 'secp256k1',
  fieldBits: 256,
  citation: 'Roetteler, Naehrig, Svore & Lauter (2017), "Quantum resource estimates for computing elliptic curve discrete logarithms" — 256-bit prime-field curve',
  logicalQubits: 2330,
  toffoliGates: 1.26e11,
  kind: 'published logical-resource estimate',
});

/**
 * Physical qubits from a surface-code assumption: a distance-d tile costs
 * ~2·d² physical qubits per logical qubit (data + measure). Stated as an
 * assumption in the output; this is scaling arithmetic, not measured hardware.
 */
function surfaceCodeModel(opts = {}) {
  const logicalQubits = Number(opts.logicalQubits) || SECP256K1_REFERENCE.logicalQubits;
  const distancesArg = Array.isArray(opts.distances) ? opts.distances : [17, 27, 37];
  const toffoliGates = Number(opts.toffoliGates) || SECP256K1_REFERENCE.toffoliGates;
  const toffoliSeconds = Number(opts.toffoliSeconds); // only if the caller states one

  const rows = distancesArg.map((d) => {
    const perLogical = 2 * d * d;
    const physicalQubits = logicalQubits * perLogical;
    return {
      codeDistance: d,
      physicalQubitsPerLogical: perLogical,
      physicalQubits,
      runtimeSeconds: Number.isFinite(toffoliSeconds) && toffoliSeconds > 0 ? toffoliGates * toffoliSeconds : null,
    };
  });

  return {
    curve: SECP256K1_REFERENCE.curve,
    reference: {
      citation: SECP256K1_REFERENCE.citation,
      logicalQubits,
      toffoliGates,
      kind: SECP256K1_REFERENCE.kind,
    },
    assumption: 'surface code: ~2·d² physical qubits per logical qubit (data + measure); a scaling assumption, not measured hardware',
    rows,
    runtime: rows[0].runtimeSeconds === null
      ? { value: null, note: 'no gate time supplied — runtime is not estimated' }
      : { value: rows[0].runtimeSeconds, note: 'derived from the supplied per-Toffoli time; a model, not a measurement' },
    whyThisMatters: 'a key that has never been spent exposes only a hash160 on-chain; the attack needs the public key, so exposure — not the machine — is what we control today',
  };
}

// ── Q-Day readiness, from the measured audit only ────────────────────────────

const PROTECTION_FACT = Object.freeze({
  mainnetPqSignatures: false,
  note: 'Bitcoin mainnet has no active post-quantum signature scheme. P2QRH (BIP-360) is a proposal, not activated, so no address is post-quantum protected today.',
});

function qdayReadiness(audit) {
  if (!audit || typeof audit !== 'object') {
    return { verdict: 'UNMEASURED', reason: 'no address audit was supplied', protection: PROTECTION_FACT };
  }
  const addresses = Array.isArray(audit.addresses) ? audit.addresses : [];
  const taproot = addresses.filter((r) => /^bc1p/i.test(String(r.address || ''))).length;
  const reused = addresses.filter((r) => r.exposure === 'reused' || (Number(r.reuse) || 0) > 1).length;
  const atRiskBtc = Number(audit.atRiskBtc) || 0;
  const atRiskSats = Number(audit.atRiskSats) || 0;
  const unmeasured = Number(audit.unmeasured) || 0;

  let verdict, reason;
  if (atRiskSats > 0) {
    verdict = 'EXPOSED';
    reason = `${atRiskBtc} BTC sits on addresses whose public key is already visible on-chain`;
  } else if (unmeasured > 0) {
    verdict = 'UNMEASURED';
    reason = `${unmeasured} address(es) could not be read — exposure is unknown, not safe`;
  } else if (taproot > 0 || reused > 0) {
    verdict = 'WATCH';
    reason = `${taproot} taproot address(es) publish the key in the output; ${reused} reused address(es) — both raise future exposure`;
  } else {
    verdict = 'BASELINE';
    reason = 'no exposed or reused address found; every key is unpublished until its first spend';
  }

  return {
    verdict, reason, atRiskBtc, atRiskSats, taproot, reused, unmeasured,
    protection: PROTECTION_FACT,
    mitigation: 'one fresh P2WPKH address per invoice, sweep spent addresses to a new one, avoid taproot for long-term cold storage until a PQ signature scheme activates, and keep the xpub sealed under btcQuantum.hybridEncrypt',
  };
}

// ── status / report ───────────────────────────────────────────────────────────

function simulatorInfo() {
  return {
    kind: 'exact statevector simulator',
    maxQubits: MAX_QUBITS,
    gates: ['H', 'X', 'Y', 'Z', 'S', 'T', 'phase', 'CNOT', 'CZ', 'SWAP', 'controlled-phase'],
    algorithms: ['shor (period finding + factorisation)', 'grover (search)'],
    limits: { shorMaxN: MAX_SHOR_N, groverMaxBits: MAX_GROVER_BITS },
  };
}

function status() {
  return {
    generatedAt: new Date().toISOString(),
    simulator: simulatorInfo(),
    resourceModel: surfaceCodeModel(),
    protection: PROTECTION_FACT,
    docs: 'docs/btc-qubit.md',
  };
}

module.exports = {
  MAX_QUBITS, MAX_SHOR_N, MAX_GROVER_BITS,
  QuantumRegister,
  inverseQft, inverseQftDirect,
  runShor, runGrover,
  continuedFraction, modPow, gcd,
  SECP256K1_REFERENCE, PROTECTION_FACT,
  surfaceCodeModel, qdayReadiness, simulatorInfo, status,
  _internal: { gcd, modPow, continuedFraction },
};
