/**
 * Generates contracts/test/vectors/shield-pool.json: a real sequence of ShieldPool transactions, each proven on the
 * root the previous one left behind.
 *
 *   tsx scripts/gen-pool-vectors.ts
 *
 *   0  Alice deposits 10 HYPE (two dummy inputs; outputs 10 HYPE to Alice and a zero note)
 *   1  Alice pays Bob 4 HYPE privately through a relayer (fee 0.01 HYPE); 5.99 HYPE change to Alice
 *   2  Bob withdraws 3.5 HYPE to a public address through the relayer (fee 0.01 HYPE); 0.49 HYPE change to Bob
 *   3  Bob tries to spend the same 4 HYPE note again: a valid proof on the current root, which the pool must
 *      reject because the nullifier is already spent
 *
 * The Foundry test deploys the pool at POOL on chain 31337, so the bound `extra` matches.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { NoteTree, ownerKey, randomDigest, commitment, unpackDigest, type Note } from "../src/spend/note.js";
import { POOL_DEPTH, NATIVE_TOKEN, dummyInput, provePoolTransaction, digestHex, type PoolTransaction } from "../src/spend/pool.js";

const CHAIN_ID = 31337n;
const POOL = "0x5EA1ED0000000000000000000000000000000001";
const RECIPIENT = "0x000000000000000000000000000000000000bEEF";
const RELAYER = "0x000000000000000000000000000000000000Fee0";
const ZERO = "0x0000000000000000000000000000000000000000";
const HYPE = 10n ** 18n;
const MEMO = 1200; // about an ML-KEM-768 ciphertext plus a sealed note opening

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const tree = new NoteTree(POOL_DEPTH);
const emptyRoot = digestHex(tree.root);

const aliceSk = randomDigest();
const bobSk = randomDigest();
const noteFor = (sk: number[], value: bigint): Note => ({ pk: ownerKey(sk), rho: randomDigest(), value, token: NATIVE_TOKEN });
const units = (wei: bigint) => wei / 10n ** 9n;
const memo = () => new Uint8Array(randomBytes(MEMO));
const bind = (recipient: string, relayer: string, fee: bigint) => ({ chainId: CHAIN_ID, pool: POOL, recipient, relayer, fee, memo1: memo(), memo2: memo() });

const txs: PoolTransaction[] = [];
const time = (label: string, f: () => PoolTransaction) => {
  const t0 = performance.now();
  const tx = f();
  txs.push(tx);
  tree.insertPair(unpackDigest(BigInt(tx.commitments[0])), unpackDigest(BigInt(tx.commitments[1])));
  console.log(`${label}: ${((performance.now() - t0) / 1000).toFixed(1)} s, proof ${(tx.proof.length - 2) / 2} bytes`);
};

// 0: deposit
const a10 = noteFor(aliceSk, units(10n * HYPE));
time("deposit", () => provePoolTransaction(tree, [dummyInput(), dummyInput()], [{ note: a10 }, { note: noteFor(aliceSk, 0n) }], { deposit: 10n * HYPE, withdrawal: 0n }, bind(ZERO, ZERO, 0n)));
const iA10 = tree.size - 2;

// 1: private transfer with a relayer fee
const fee = HYPE / 100n;
const b4 = noteFor(bobSk, units(4n * HYPE));
const aChange = noteFor(aliceSk, units(10n * HYPE - 4n * HYPE - fee));
time("transfer", () =>
  provePoolTransaction(
    tree,
    [{ real: true, sk: aliceSk, note: a10, path: tree.path(iA10) }, dummyInput()],
    [{ note: b4 }, { note: aChange }],
    { deposit: 0n, withdrawal: 0n },
    bind(ZERO, RELAYER, fee),
  ),
);
const iB4 = tree.size - 2;
if (digestHex(commitment(b4)) !== txs[1].commitments[0]) throw new Error("commitment mismatch");

// 2: withdrawal with a relayer fee
const out = (7n * HYPE) / 2n;
time("withdraw", () =>
  provePoolTransaction(
    tree,
    [{ real: true, sk: bobSk, note: b4, path: tree.path(iB4) }, dummyInput()],
    [{ note: noteFor(bobSk, units(4n * HYPE - out - fee)) }, { note: noteFor(bobSk, 0n) }],
    { deposit: 0n, withdrawal: out },
    bind(RECIPIENT, RELAYER, fee),
  ),
);

// 3: double spend of Bob's 4 HYPE note, proven on the current root
time("double spend", () =>
  provePoolTransaction(
    tree,
    [{ real: true, sk: bobSk, note: b4, path: tree.path(iB4) }, dummyInput()],
    [{ note: noteFor(bobSk, 0n) }, { note: noteFor(bobSk, 0n) }],
    { deposit: 0n, withdrawal: 4n * HYPE - fee },
    bind(RECIPIENT, RELAYER, fee),
  ),
);

const vecDir = join(root, "contracts", "test", "vectors");
mkdirSync(vecDir, { recursive: true });
const json = {
  chainId: Number(CHAIN_ID),
  pool: POOL,
  emptyRoot,
  txs: txs.map((t) => ({ ...t, deposit: t.deposit.toString(), withdrawal: t.withdrawal.toString(), fee: t.fee.toString() })),
};
writeFileSync(join(vecDir, "shield-pool.json"), JSON.stringify(json, null, 1) + "\n");
console.log(`wrote ${txs.length} transactions, empty root ${emptyRoot}`);
