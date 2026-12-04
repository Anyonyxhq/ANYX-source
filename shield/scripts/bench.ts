/**
 * Prover benchmark for the spend circuit: build a real 2-in-2-out transfer at the production tree depth,
 * prove, verify, report timings and proof size.  Usage: tsx scripts/bench.ts [depth] [runs]
 *
 * On Windows laptops a long-running console process may be power-throttled (EcoQoS) after its first seconds:
 * later runs in the same process then slow down 2–3× across the board. Trust run 0 of a fresh process.
 */
import { randomDigest, ownerKey, commitment, NoteTree, type Note, type Digest } from "../src/spend/note.js";
import { spendAir, buildSpendTrace, publicInputs, traceLogN, type InputWitness } from "../src/spend/air.js";
import { setup, prove, verify, verifierKey, layout, type Proof } from "../src/stark/stark.js";
import { DEFAULT_PARAMS, conjecturedSecurityBits } from "../src/stark/air.js";

const depth = Number(process.argv[2] ?? 24);
const runs = Number(process.argv[3] ?? 3);

function proofBytes(p: Proof): number {
  let n = 32 * 2 + 16 * (p.traceZ.length + p.traceZW.length + p.fixedZ.length + p.compZ.length);
  n += 32 * p.friRoots.length + 16 * p.finalPoly.length + 8;
  for (const q of p.queries) {
    n += 4 * q.traceRow.length + 32 * q.tracePath.length;
    n += 4 * q.fixedRow.length + 32 * q.fixedPath.length;
    n += 16 * q.compRow.length + 32 * q.compPath.length;
    for (const f of q.fri) n += 16 * f.leaf.length + 32 * f.path.length;
  }
  return n;
}

const sk: Digest = randomDigest();
const pk = ownerKey(sk);
const note = (value: bigint): Note => ({ pk, rho: randomDigest(), value, token: 0 });

let t = performance.now();
const air = spendAir(depth);
const s = setup(air, DEFAULT_PARAMS);
const vk = verifierKey(s);
const lay = layout(air, DEFAULT_PARAMS);
console.log(`depth ${depth}: N = 2^${traceLogN(depth)}, LDE 2^${lay.logL}, ${air.numTrace} trace + ${air.numFixed} fixed columns, ${air.constraints.length} constraints, max degree ${lay.maxDegree}`);
console.log(`params ${JSON.stringify(DEFAULT_PARAMS)} → conjectured ${conjecturedSecurityBits(DEFAULT_PARAMS)} bits`);
console.log(`setup ${(performance.now() - t).toFixed(0)} ms`);

const tree = new NoteTree(depth);
const a = note(7_000_000_000n);
const b = note(3_000_000_000n);
for (let i = 0; i < 37; i++) tree.insert(randomDigest());
const ia = tree.insert(commitment(a));
const ib = tree.insert(commitment(b));
const ins: [InputWitness, InputWitness] = [
  { real: true, sk, note: a, path: tree.path(ia) },
  { real: true, sk, note: b, path: tree.path(ib) },
];

for (let r = 0; r < runs; r++) {
  t = performance.now();
  const w = buildSpendTrace(depth, ins, [{ note: note(6_000_000_000n) }, { note: note(3_900_000_000n) }], 0n, 100_000_000n, tree.root, 0);
  const tw = performance.now() - t;
  const pubs = publicInputs(w.statement);
  t = performance.now();
  const timings: Record<string, number> = {};
  const proof = prove(s, w.trace, pubs, { check: r === 0, timings });
  const tp = performance.now() - t;
  t = performance.now();
  verify(vk, proof, pubs);
  const tv = performance.now() - t;
  console.log(`run ${r}: witness ${tw.toFixed(0)} ms, prove ${tp.toFixed(0)} ms, verify ${tv.toFixed(0)} ms, proof ${(proofBytes(proof) / 1024).toFixed(1)} KiB`);
  console.log("   " + Object.entries(timings).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(", "));
}
