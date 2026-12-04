#!/usr/bin/env node
'use strict';
/**
 * btc-qubit.cjs — operator entry point for the qubit layer.
 *
 *   node scripts/btc-qubit.cjs status
 *   node scripts/btc-qubit.cjs shor [N] [a]        # real Shor run on the simulator
 *   node scripts/btc-qubit.cjs grover [bits] [target]
 *   node scripts/btc-qubit.cjs qday [--offline]    # readiness from the live audit
 *   node scripts/btc-qubit.cjs model               # secp256k1 resource model
 *
 * Everything here executes genuine statevector quantum gates. The secp256k1
 * resource figures are a model: published logical counts + a stated surface-code
 * assumption. Nothing is printed as measured hardware that was not measured.
 */

const path = require('path');
const q = require(path.join(__dirname, '..', 'server', 'src', 'btcQubit.js'));
const quantum = require(path.join(__dirname, '..', 'server', 'src', 'btcQuantum.js'));

const [, , cmd, ...args] = process.argv;
const flag = (name) => args.includes(name);
const nums = args.filter((a) => !a.startsWith('--')).map(Number).filter((n) => Number.isFinite(n));

async function main() {
  if (cmd === 'status') {
    console.log(JSON.stringify({ simulator: q.simulatorInfo(), resourceModel: q.surfaceCodeModel(), protection: q.PROTECTION_FACT }, null, 2));
    return;
  }
  if (cmd === 'model') {
    console.log(JSON.stringify(q.surfaceCodeModel(), null, 2));
    return;
  }
  if (cmd === 'shor') {
    const N = nums[0] ?? 15;
    const a = nums[1] ?? 7;
    console.log(JSON.stringify(q.runShor({ N, a }), null, 2));
    return;
  }
  if (cmd === 'grover') {
    const bits = nums[0] ?? 6;
    const target = nums[1];
    console.log(JSON.stringify(q.runGrover({ bits, target }), null, 2));
    return;
  }
  if (cmd === 'qday') {
    const offline = flag('--offline');
    const sources = quantum.auditSources();
    const audit = await quantum.auditAddresses({ addresses: sources.addresses.slice(0, 20), offline });
    console.log(JSON.stringify({
      qday: q.qdayReadiness(audit),
      audit: { invoices: sources.invoices, audited: audit.audited, unmeasured: audit.unmeasured, atRiskBtc: audit.atRiskBtc },
      resourceModel: q.surfaceCodeModel(),
    }, null, 2));
    return;
  }
  console.log(`usage:
  status
  model
  shor [N] [a]            (defaults N=15 a=7; 3 <= N <= ${q.MAX_SHOR_N})
  grover [bits] [target]  (defaults bits=6; 2 <= bits <= ${q.MAX_GROVER_BITS})
  qday [--offline]`);
  process.exit(2);
}

main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
