import { keccak, toHex, type Bytes } from "../hash.js";
import { setup, prove, verify, verifierKey, type Setup } from "../stark/stark.js";
import { DEFAULT_PARAMS } from "../stark/air.js";
import { serializeProof, deserializeProof, proofShape } from "../stark/serialize.js";
import { spendAir, buildSpendTrace, publicInputs, type InputWitness, type OutputWitness } from "./air.js";
import { MAX_VALUE, UNIT_WEI, ownerKey, packDigest, randomDigest, type Digest, type Note, type NoteTree } from "./note.js";

/**
 * Wallet side of contracts/src/shield/ShieldPool.sol: what a transaction must contain and the bytes it binds.
 * The pool computes the deposit from msg.value and the withdrawal limbs itself, so these helpers must agree with it
 * exactly; the Foundry tests run on vectors made here.
 */

export const POOL_DEPTH = 24;
export const NATIVE_TOKEN = 0;

export interface PoolBinding {
  chainId: bigint;
  pool: string; // address
  recipient: string;
  relayer: string;
  fee: bigint; // wei
  memo1: Bytes;
  memo2: Bytes;
}

export interface PoolTransaction {
  root: string; // bytes32 hex
  nullifiers: [string, string];
  commitments: [string, string];
  newRoot: string;
  deposit: bigint; // wei, sent as msg.value
  withdrawal: bigint; // wei
  recipient: string;
  relayer: string;
  fee: bigint; // wei
  memo1: string; // hex
  memo2: string;
  proof: string; // hex
}

const word = (x: bigint): Bytes => {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
};
const addressWord = (a: string): Bytes => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`not an address: ${a}`);
  return word(BigInt(a));
};

/** keccak256(abi.encode(chainid, pool, recipient, relayer, fee, keccak256(memo1), keccak256(memo2))), as ShieldPool.extraOf. */
export function poolExtra(b: PoolBinding): Bytes {
  return keccak(word(b.chainId), addressWord(b.pool), addressWord(b.recipient), addressWord(b.relayer), word(b.fee), keccak(b.memo1), keccak(b.memo2));
}

export function digestHex(d: Digest): string {
  return "0x" + packDigest(d).toString(16).padStart(64, "0");
}

/** Wei to note units (1 gwei). Throws unless the amount is whole units and fits a note, as the pool does. */
export function toUnits(wei: bigint): bigint {
  if (wei < 0n || wei % UNIT_WEI !== 0n) throw new Error("amount must be a whole number of gwei");
  const u = wei / UNIT_WEI;
  if (u > MAX_VALUE) throw new Error("amount too large for one note");
  return u;
}

/** A zero-value input that is not checked against the tree. Its nullifier is random and harmless to record. */
export function dummyInput(): InputWitness {
  const sk = randomDigest();
  // the circuit derives every input's owner key from its spend key, dummies included
  const note: Note = { pk: ownerKey(sk), rho: randomDigest(), value: 0n, token: NATIVE_TOKEN };
  return { real: false, sk, note, path: { siblings: [], bits: [] } };
}

let cached: Setup | undefined;
export function poolSetup(): Setup {
  return (cached ??= setup(spendAir(POOL_DEPTH), DEFAULT_PARAMS));
}

/**
 * Proves one pool transaction against `tree` (the off-chain mirror of the pool at its current root). The tree is not
 * changed: it follows the pool's Commitment events, so a transaction that never lands leaves it in step with the
 * chain. Checks the proof with the reference verifier before returning it.
 */
export function provePoolTransaction(
  tree: NoteTree,
  inputs: [InputWitness, InputWitness],
  outputs: [OutputWitness, OutputWitness],
  amounts: { deposit: bigint; withdrawal: bigint },
  binding: PoolBinding,
): PoolTransaction {
  if (tree.depth !== POOL_DEPTH) throw new Error(`the pool tree has depth ${POOL_DEPTH}`);
  const s = poolSetup();
  const pin = toUnits(amounts.deposit);
  const pout = toUnits(amounts.withdrawal + binding.fee);
  const w = buildSpendTrace(POOL_DEPTH, inputs, outputs, pin, pout, tree.root, tree.insertion(), NATIVE_TOKEN);
  const publics = publicInputs(w.statement);
  const extra = poolExtra(binding);
  const proof = serializeProof(prove(s, w.trace, publics, { extra }));
  verify(verifierKey(s), deserializeProof(proof, proofShape(s.air, s.params, s.layout)), publics, extra);
  return {
    root: digestHex(w.statement.root),
    nullifiers: [digestHex(w.statement.nf[0]), digestHex(w.statement.nf[1])],
    commitments: [digestHex(w.statement.out[0]), digestHex(w.statement.out[1])],
    newRoot: digestHex(w.statement.rootNew),
    deposit: amounts.deposit,
    withdrawal: amounts.withdrawal,
    recipient: binding.recipient,
    relayer: binding.relayer,
    fee: binding.fee,
    memo1: toHex(binding.memo1),
    memo2: toHex(binding.memo2),
    proof: toHex(proof),
  };
}
