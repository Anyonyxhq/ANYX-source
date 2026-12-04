/**
 * Generates the on-chain verifier for the spend circuit and a test vector for the Foundry tests.
 *
 *   tsx scripts/gen-solidity.ts [depth]
 *
 * Writes contracts/src/shield/SpendVerifier.sol, SpendAirEval*.sol (as many as the code size limit requires)
 * and contracts/test/vectors/shield-spend.json.
 */
import { mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setup, prove, verify, verifierKey } from "../src/stark/stark.js";
import { DEFAULT_PARAMS } from "../src/stark/air.js";
import { serializeProof, deserializeProof, proofShape } from "../src/stark/serialize.js";
import { emitAirEvals, emitVerifier } from "../src/solidity/codegen.js";
import { spendAir, buildSpendTrace, publicInputs, type InputWitness } from "../src/spend/air.js";
import { randomDigest, ownerKey, commitment, NoteTree, type Note } from "../src/spend/note.js";
import { keccak, toHex } from "../src/hash.js";

const depth = Number(process.argv[2] ?? 24);
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const srcDir = join(root, "contracts", "src", "shield");
const vecDir = join(root, "contracts", "test", "vectors");

const air = spendAir(depth);
const s = setup(air, DEFAULT_PARAMS);
mkdirSync(srcDir, { recursive: true });
for (const f of readdirSync(srcDir)) if (/^Spend(AirEval\d*|Verifier)\.sol$/.test(f)) rmSync(join(srcDir, f));
const evals = emitAirEvals(s, "SpendAirEval");
for (const e of evals) {
  writeFileSync(join(srcDir, `${e.name}.sol`), e.source);
  console.log(`${e.name}.sol: constraints ${e.start}..${e.end - 1}, ${e.statements} statements`);
}
writeFileSync(join(srcDir, "SpendVerifier.sol"), emitVerifier(s, "SpendVerifier", evals, { debugGas: !!process.env.DEBUG_GAS }));

// a real statement: two notes in a tree with other leaves, a private transfer plus a withdrawal
const sk = randomDigest();
const pk = ownerKey(sk);
const note = (value: bigint): Note => ({ pk, rho: randomDigest(), value, token: 0 });
const tree = new NoteTree(depth);
for (let i = 0; i < 3; i++) tree.insertPair(randomDigest(), randomDigest());
const a = note(7_000_000_000n);
const b = note(3_000_000_000n);
const ia = tree.insertPair(commitment(a), commitment(b));
const ib = ia + 1;
const ins: [InputWitness, InputWitness] = [
  { real: true, sk, note: a, path: tree.path(ia) },
  { real: true, sk, note: b, path: tree.path(ib) },
];
const w = buildSpendTrace(depth, ins, [{ note: note(6_000_000_000n) }, { note: note(2_900_000_000n) }], 0n, 1_100_000_000n, tree.root, tree.insertion(), 0);
const publics = publicInputs(w.statement);
const extra = keccak(new TextEncoder().encode("recipient|relayer|fee"));
const proof = prove(s, w.trace, publics, { extra });
const bytes = serializeProof(proof);
verify(verifierKey(s), deserializeProof(bytes, proofShape(air, DEFAULT_PARAMS, s.layout)), publics, extra);

mkdirSync(vecDir, { recursive: true });
writeFileSync(
  join(vecDir, "shield-spend.json"),
  JSON.stringify({ depth, proof: toHex(bytes), publics, extra: toHex(extra) }, null, 1) + "\n",
);
console.log(`vector: proof ${bytes.length} bytes, ${publics.length} publics`);
