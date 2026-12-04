'use strict';
/**
 * btc-qubit-probe.mjs — proves the qubit layer actually runs quantum mechanics
 * before anything in the stack is allowed to quote it.
 *
 * Checks: gate correctness (Bell, X, norm), the inverse-QFT circuit against the
 * ideal unitary, Shor end to end (real factorisations, deterministic seeding,
 * honest failure, bounds, classical gcd shortcut), Grover across bit sizes,
 * the surface-code arithmetic, and Q-Day verdicts that never invent a result.
 */
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const q = require(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'btcQubit.js'));
const { QuantumRegister } = q;

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
};
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

console.log('btc-qubit probe');

// ── 1. gates
{
  const r = new QuantumRegister(2);
  r.h(0); r.cx(0, 1);
  const s = Math.SQRT1_2;
  ok('Bell state: |00⟩ amplitude 1/√2', close(r.re[0], s) && close(r.im[0], 0));
  ok('Bell state: |11⟩ amplitude 1/√2', close(r.re[3], s) && close(r.im[3], 0));
  ok('Bell state: |01⟩ and |10⟩ are empty', close(r.re[1], 0) && close(r.re[2], 0));
  ok('Bell state norm 1', close(r.norm(), 1, 1e-12));

  const x = new QuantumRegister(1); x.x(0);
  ok('X on |0⟩ gives |1⟩', close(x.re[1], 1) && close(x.re[0], 0));

  const z = new QuantumRegister(1); z.h(0); z.z(0); z.h(0);
  ok('H·Z·H = X (phase through interference)', close(z.re[1], 1, 1e-12));

  const t = new QuantumRegister(1); t.x(0); t.t(0);
  ok('T on |1⟩ adds e^{iπ/4} phase',
    close(t.re[1], Math.SQRT1_2, 1e-12) && close(t.im[1], Math.SQRT1_2, 1e-12) && close(t.re[0], 0, 1e-12));

  const big = new QuantumRegister(8, 7);
  for (let j = 0; j < 8; j++) big.h(j);
  for (let j = 0; j < 7; j++) big.cx(j, j + 1);
  big.s(0); big.t(3); big.cz(1, 5); big.swap(2, 6);
  ok('unitary gate sequence preserves the norm', close(big.norm(), 1, 1e-10));
  ok('qubit cap is enforced (21 throws)', throws(() => new QuantumRegister(q.MAX_QUBITS + 1)));
}

// ── 2. the inverse QFT circuit equals the ideal unitary
{
  const randomState = (n) => {
    const r = new QuantumRegister(n, 12345);
    const re = new Float64Array(r.dim), im = new Float64Array(r.dim);
    let s = 0;
    for (let i = 0; i < r.dim; i++) {
      const a = Math.sin(i * 1.7 + 0.3), b = Math.cos(i * 2.3 + 0.1);
      re[i] = a; im[i] = b; s += a * a + b * b;
    }
    const k = Math.sqrt(s);
    for (let i = 0; i < r.dim; i++) { re[i] /= k; im[i] /= k; }
    r.re = re; r.im = im;
    return r;
  };
  for (const t of [2, 3, 4, 5, 6]) {
    const a = randomState(t), b = randomState(t);
    q.inverseQft(a, t);
    q.inverseQftDirect(b, t);
    let err = 0;
    for (let i = 0; i < a.dim; i++) err = Math.max(err, Math.hypot(a.re[i] - b.re[i], a.im[i] - b.im[i]));
    ok(`inverse-QFT circuit matches the ideal unitary (t=${t})`, err < 1e-10, `max err ${err.toExponential(2)}`);
  }
  const uniform = new QuantumRegister(5);
  for (let j = 0; j < 5; j++) uniform.h(j);
  q.inverseQft(uniform, 5);
  ok('IQFT of the uniform superposition is |0…0⟩', close(uniform.re[0], 1, 1e-10) && close(uniform.norm(), 1, 1e-10));
}

// ── 3. Shor, executed
{
  const r1 = q.runShor({ N: 15, a: 7, seed: 0xC0FFEE });
  ok('Shor N=15 a=7 finds period 4', r1.ok && r1.period === 4);
  ok('Shor N=15 a=7 factors 3×5', r1.ok && r1.factors.join('×') === '3×5');

  const r2 = q.runShor({ N: 21, a: 2, seed: 0xC0FFEE });
  ok('Shor N=21 a=2 factors 3×7', r2.ok && r2.factors.join('×') === '3×7');

  const r3 = q.runShor({ N: 35, a: 3, seed: 0xC0FFEE });
  ok('Shor N=35 a=3 factors 5×7', r3.ok && r3.factors.join('×') === '5×7');

  const r4 = q.runShor({ N: 77, a: 3, seed: 0xC0FFEE });
  ok('Shor N=77 a=3 factors 7×11', r4.ok && r4.factors.join('×') === '7×11');

  const g = q.runShor({ N: 15, a: 3 });
  ok('shared factor is reported as a classical shortcut, not a quantum result',
    g.ok && g.method === 'classical-gcd' && g.factors.join('×') === '3×5');

  const bad = q.runShor({ N: 21, a: 5, seed: 0xC0FFEE });
  ok('a genuine probabilistic miss reports ok:false (never a fabricated factor)',
    bad.ok === false && bad.factors === null && typeof bad.reason === 'string');
  ok('the miss still names the recovered period', bad.period === 6);

  const again = q.runShor({ N: 15, a: 7, seed: 0xC0FFEE });
  ok('seeded runs are deterministic', again.ok === r1.ok && again.period === r1.period && again.factors.join() === r1.factors.join());

  ok('N above the cap is refused', throws(() => q.runShor({ N: 256, a: 2 })));
  ok('a below 2 is refused', throws(() => q.runShor({ N: 15, a: 1 })));
  ok('the run reports its qubit budget', r1.ok && r1.qubits === r1.precisionQubits + r1.valueQubits && r1.qubits <= q.MAX_QUBITS);
}

// ── 4. Grover, executed
{
  const g = q.runGrover({ bits: 6, target: 17, seed: 42 });
  ok('Grover finds its target (6 qubits, 64 items)', g.success && g.measured === 17);
  ok('Grover reports the √N speed-up honestly', g.iterations === 6 && g.probability > 0.9);

  let allOk = true;
  for (const bits of [3, 4, 5, 7, 8, 9, 10, 12]) {
    const target = Math.floor((1 << bits) * 0.37);
    const run = q.runGrover({ bits, target, seed: 7 });
    if (!run.success) { allOk = false; console.log(`    (bits=${bits} missed target ${target} with ${run.measured})`); }
  }
  ok('Grover succeeds across bit sizes 3..12', allOk);
  ok('an out-of-range target is refused', throws(() => q.runGrover({ bits: 4, target: 16 })));
  ok('bits above the cap are refused', throws(() => q.runGrover({ bits: q.MAX_GROVER_BITS + 1 })));
}

// ── 5. the secp256k1 model — arithmetic, stated as an assumption
{
  const m = q.surfaceCodeModel();
  ok('model cites the published 256-bit ECDLP logical count', m.reference.logicalQubits === 2330 && m.reference.toffoliGates === 1.26e11);
  ok('the citation is carried in the output', /Roetteler/.test(m.reference.citation));
  ok('physical qubits = logical × 2·d² for every row',
    m.rows.every((r) => r.physicalQubits === m.reference.logicalQubits * 2 * r.codeDistance * r.codeDistance));
  ok('the surface-code factor is labelled an assumption', /assumption/.test(m.assumption));
  ok('runtime is null when no gate time is supplied', m.runtime.value === null && m.rows.every((r) => r.runtimeSeconds === null));
  const timed = q.surfaceCodeModel({ toffoliSeconds: 1e-6 });
  ok('runtime is computed only from a supplied gate time', Number.isFinite(timed.runtime.value) && timed.runtime.value > 0);
}

// ── 6. Q-Day readiness — from the measured audit, never invented
{
  const exposed = q.qdayReadiness({ atRiskSats: 1234, atRiskBtc: 0.00001234, unmeasured: 0, addresses: [{ address: 'bc1q…', exposure: 'pubkey-revealed-by-spend', reuse: 1 }] });
  ok('exposed balance reads EXPOSED', exposed.verdict === 'EXPOSED' && exposed.atRiskBtc > 0);

  const unmeasured = q.qdayReadiness({ atRiskSats: 0, atRiskBtc: 0, unmeasured: 2, addresses: [] });
  ok('unread addresses read UNMEASURED, not safe', unmeasured.verdict === 'UNMEASURED');

  const watch = q.qdayReadiness({ atRiskSats: 0, atRiskBtc: 0, unmeasured: 0, addresses: [{ address: 'bc1p…', exposure: 'pubkey-in-output', reuse: 0 }] });
  ok('a taproot address reads WATCH', watch.verdict === 'WATCH' && watch.taproot === 1);

  const clean = q.qdayReadiness({ atRiskSats: 0, atRiskBtc: 0, unmeasured: 0, addresses: [{ address: 'bc1q…', exposure: 'unpublished', reuse: 0 }] });
  ok('unpublished keys read BASELINE', clean.verdict === 'BASELINE');

  ok('no audit reads UNMEASURED', q.qdayReadiness(null).verdict === 'UNMEASURED');
  ok('the protection fact is stated: no mainnet PQ signatures', q.PROTECTION_FACT.mainnetPqSignatures === false && /no active post-quantum/.test(q.PROTECTION_FACT.note));
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
