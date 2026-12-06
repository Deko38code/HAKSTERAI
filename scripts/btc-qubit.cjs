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
  if (cmd === 'puzzle') {
    const top = Math.max(1, nums[0] || 15);
    const asJson = flag('--json');
    const itemsFile = path.join(__dirname, '..', 'server', 'data', 'btc-harvest', 'items.jsonl');
    const fsLocal = require('fs');
    let rows = [];
    if (fsLocal.existsSync(itemsFile)) {
      const seen = new Set();
      for (const line of fsLocal.readFileSync(itemsFile, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t) continue;
        let r;
        try { r = JSON.parse(t); } catch { continue; }
        if (r.source !== 'puzzle') continue;
        const n = Number(r.puzzle);
        if (!Number.isFinite(n) || !(Number(r.balanceBtc) > 0)) continue;
        if (seen.has(n)) continue; // newest-wins not needed: keep first funded hit
        seen.add(n);
        rows.push({ puzzle: n, address: r.address, btc: Number(r.balanceBtc) });
      }
    }
    rows.sort((a, b) => b.btc - a.btc);
    rows = rows.slice(0, top);

    // Honest per-puzzle cost. Puzzle #n key lives in [2^(n-1), 2^n): search space 2^(n-1).
    // Costs are expressed in log2 so nothing overflows and every figure is auditable.
    const log2pi4 = Math.log2(Math.PI / 4); // ≈ -0.3485
    const analysed = rows.map((r) => {
      const n = r.puzzle;
      const rangeLog2 = n - 1;                       // keys to search
      const genericLog2 = rangeLog2 / 2;             // Pollard kangaroo ~ sqrt(range) group ops
      const groverLog2 = genericLog2 + log2pi4;      // Grover ~ (pi/4)*sqrt(range) oracle calls
      const qubitsNeeded = n;                        // key register; ancillas for EC-add are extra
      return {
        puzzle: n,
        btc: r.btc,
        address: r.address,
        keyBits: n,
        rangeLog2,
        classicalKangarooLog2: genericLog2,
        classicalKangarooOps: `~2^${genericLog2.toFixed(1)}`,
        groverOracleCalls: `~2^${groverLog2.toFixed(1)}`,
        groverLogicalQubits: `${qubitsNeeded}+ (key register; EC-add ancillas on top)`,
        fitsSimulator: qubitsNeeded <= q.MAX_QUBITS,
        // Shor needs the on-chain public key. A funded, unspent P2PKH address reveals only
        // hash160(pubkey), so Shor cannot be pointed at it. This is the key honest limit.
        shorApplicable: false,
        shorNote: 'unspent P2PKH exposes only hash160 — no public key on-chain, so Shor does not apply; only key-space search (kangaroo/Grover) can touch it',
        verdict: qubitsNeeded <= q.MAX_QUBITS
          ? 'SIMULATOR-REACHABLE (toy width)'
          : `QUANTUM OUT OF REACH (${qubitsNeeded - q.MAX_QUBITS} qubits over our ${q.MAX_QUBITS}-qubit cap; no such machine exists)`,
      };
    });

    if (asJson) {
      console.log(JSON.stringify({ simulator: q.simulatorInfo(), fundedPuzzles: analysed.length, puzzles: analysed }, null, 2));
      return;
    }
    const line = '─'.repeat(96);
    console.log(`Bitcoin puzzle — quantum vs classical cost  (simulator cap ${q.MAX_QUBITS} qubits)`);
    console.log(line);
    console.log('puzzle    BTC        range      kangaroo      Grover        Shor?  verdict');
    for (const a of analysed) {
      console.log(
        `#${String(a.puzzle).padEnd(5)} ${a.btc.toFixed(4).padStart(10)} 2^${String(a.rangeLog2).padEnd(4)} ` +
        `${a.classicalKangarooOps.padStart(12)} ${a.groverOracleCalls.padStart(12)}  ` +
        `${(a.shorApplicable ? 'yes' : 'no').padEnd(4)}  ${a.verdict}`
      );
    }
    console.log(line);
    console.log('Shor is "no" for every line: these are funded, unspent P2PKH addresses, so no public key is');
    console.log('on-chain. Shor needs the public key; an unspent address shows only hash160. The only attack is');
    console.log('key-space search — Pollard kangaroo (what solved #66) or Grover (needs a fault-tolerant machine');
    console.log(`with >= the key register in logical qubits). At ${q.MAX_QUBITS} qubits our simulator reaches nothing here.`);
    return;
  }
  console.log(`usage:
  status
  model
  shor [N] [a]            (defaults N=15 a=7; 3 <= N <= ${q.MAX_SHOR_N})
  grover [bits] [target]  (defaults bits=6; 2 <= bits <= ${q.MAX_GROVER_BITS})
  qday [--offline]
  puzzle [--top N] [--json]  quantum vs classical cost for funded puzzle addresses`);
  process.exit(2);
}

main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
