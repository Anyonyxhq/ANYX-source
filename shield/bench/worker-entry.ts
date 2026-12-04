/**
 * Browser benchmark: runs inside a Web Worker, the way the wallet will prove. Bundle with esbuild
 * (format iife) and start it as `new Worker(url)`; post `{ depth }`, receive the timings.
 */
import { randomDigest, ownerKey, commitment, NoteTree, type Note } from "../src/spend/note.js";
import { spendAir, buildSpendTrace, publicInputs, type InputWitness } from "../src/spend/air.js";
import { setup, prove, verify, verifierKey } from "../src/stark/stark.js";
import { DEFAULT_PARAMS } from "../src/stark/air.js";
import { serializeProof } from "../src/stark/serialize.js";

self.onmessage = (ev: MessageEvent<{ depth: number }>) => {
  const { depth } = ev.data;
  let t = performance.now();
  const s = setup(spendAir(depth), DEFAULT_PARAMS);
  const tSetup = performance.now() - t;

  const sk = randomDigest();
  const pk = ownerKey(sk);
  const note = (value: bigint): Note => ({ pk, rho: randomDigest(), value, token: 0 });
  const tree = new NoteTree(depth);
  const a = note(7_000_000_000n);
  const b = note(3_000_000_000n);
  const ia = tree.insert(commitment(a));
  const ib = tree.insert(commitment(b));
  const ins: [InputWitness, InputWitness] = [
    { real: true, sk, note: a, path: tree.path(ia) },
    { real: true, sk, note: b, path: tree.path(ib) },
  ];
  t = performance.now();
  const w = buildSpendTrace(depth, ins, [{ note: note(6_000_000_000n) }, { note: note(3_900_000_000n) }], 0n, 100_000_000n, tree.root, 0);
  const tWitness = performance.now() - t;
  const pubs = publicInputs(w.statement);
  const timings: Record<string, number> = {};
  t = performance.now();
  const proof = prove(s, w.trace, pubs, { check: false, timings });
  const tProve = performance.now() - t;
  t = performance.now();
  verify(verifierKey(s), proof, pubs);
  const tVerify = performance.now() - t;
  (self as unknown as Worker).postMessage({ tSetup, tWitness, tProve, tVerify, timings, bytes: serializeProof(proof).length });
};
