import { P } from "../field.js";
import { compress, DIGEST } from "../poseidon2.js";

/**
 * Notes, keys, commitments and nullifiers of the shielded pool. Everything is Poseidon2 (hash-based), so
 * ownership and unlinkability do not rest on any discrete-log assumption.
 *
 *   spend key   sk  : 8 random field elements (≈ 248 bits)
 *   owner key   pk  = H(sk ‖ TAG_PK, 0…)
 *   commitment  cm  = H(H(pk ‖ ρ) ‖ v_lo, v_hi, token, TAG_CM, 0, 0, 0, 0)
 *   nullifier   nf  = H(cm ‖ sk)
 *   tree node       = H(left ‖ right), fixed depth, empty leaf = 0^8
 *
 * H is the truncated Poseidon2 permutation (16 → 8 elements). Values are counted in units of 1 gwei
 * (10^9 wei) and split into two 28-bit limbs, so a note holds at most 2^56 − 1 units (≈ 7.2·10^7 HYPE).
 * 28-bit limbs keep every balance sum in the circuit far below p, so no equation can wrap around the modulus.
 */

export const TAG_PK = 1;
export const TAG_CM = 2;
export const LIMB_BITS = 28;
export const LIMB = 1 << LIMB_BITS;
export const MAX_VALUE = (1n << BigInt(2 * LIMB_BITS)) - 1n;
export const UNIT_WEI = 10n ** 9n;

export type Digest = number[]; // 8 elements

export interface Note {
  pk: Digest;
  rho: Digest;
  value: bigint; // in units
  token: number;
}

export function randomDigest(): Digest {
  const out: number[] = [];
  const buf = new Uint32Array(1);
  while (out.length < DIGEST) {
    crypto.getRandomValues(buf);
    const v = buf[0] >>> 1; // 31 bits, reject ≥ p: uniform
    if (v < P) out.push(v);
  }
  return out;
}

export function ownerKey(sk: Digest): Digest {
  return compress([...sk, TAG_PK, 0, 0, 0, 0, 0, 0, 0]);
}

export function splitValue(value: bigint): [number, number] {
  if (value < 0n || value > MAX_VALUE) throw new Error("note value out of range");
  return [Number(value & BigInt(LIMB - 1)), Number(value >> BigInt(LIMB_BITS))];
}

export function commitInner(pk: Digest, rho: Digest): Digest {
  return compress([...pk, ...rho]);
}

export function commitment(n: Note): Digest {
  const [lo, hi] = splitValue(n.value);
  return compress([...commitInner(n.pk, n.rho), lo, hi, n.token, TAG_CM, 0, 0, 0, 0]);
}

export function nullifier(cm: Digest, sk: Digest): Digest {
  return compress([...cm, ...sk]);
}

export function digestToBigints(d: Digest): bigint[] {
  return d.map((x) => BigInt(x));
}

/** Pack 8 elements into one 256-bit word, element 0 in the most significant 32 bits (as on chain). */
export function packDigest(d: Digest): bigint {
  let x = 0n;
  for (const v of d) x = (x << 32n) | BigInt(v);
  return x;
}

export function unpackDigest(x: bigint): Digest {
  const out: number[] = new Array(DIGEST);
  for (let i = DIGEST - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffffffffn);
    x >>= 32n;
  }
  if (out.some((v) => v >= P)) throw new Error("digest element out of range");
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Off-chain mirror of the pool's incremental Merkle tree

export class NoteTree {
  readonly depth: number;
  readonly zeros: Digest[]; // zeros[l] = root of an empty subtree of height l
  private readonly levels: Map<number, Digest>[];
  size = 0;

  constructor(depth: number) {
    this.depth = depth;
    this.zeros = [new Array(DIGEST).fill(0)];
    for (let l = 0; l < depth; l++) this.zeros.push(compress([...this.zeros[l], ...this.zeros[l]]));
    this.levels = Array.from({ length: depth + 1 }, () => new Map());
  }

  node(level: number, index: number): Digest {
    return this.levels[level].get(index) ?? this.zeros[level];
  }

  insert(leaf: Digest): number {
    if (this.size >= 2 ** this.depth) throw new Error("tree full");
    const index = this.size++;
    let i = index;
    let h = leaf;
    this.levels[0].set(i, h);
    for (let l = 0; l < this.depth; l++) {
      const sib = this.node(l, i ^ 1);
      h = i & 1 ? compress([...sib, ...h]) : compress([...h, ...sib]);
      i >>= 1;
      this.levels[l + 1].set(i, h);
    }
    return index;
  }

  get root(): Digest {
    return this.node(this.depth, 0);
  }

  /**
   * Where the next transaction's two outputs go: the next free leaf index (always even, every transaction
   * appends a pair) and the siblings of that pair's parent, levels 1..depth−1. The spend circuit proves the new
   * root from this, so the pool contract never hashes.
   */
  insertion(): { index: number; siblings: Digest[] } {
    if (this.size % 2 !== 0) throw new Error("the pool appends leaves in pairs");
    if (this.size + 2 > 2 ** this.depth) throw new Error("tree full");
    const siblings: Digest[] = [];
    for (let l = 1; l < this.depth; l++) siblings.push(this.node(l, (this.size >>> l) ^ 1));
    return { index: this.size, siblings };
  }

  /** Appends a transaction's two outputs. */
  insertPair(a: Digest, b: Digest): number {
    if (this.size % 2 !== 0) throw new Error("the pool appends leaves in pairs");
    const i = this.insert(a);
    this.insert(b);
    return i;
  }

  /** Sibling digests from the leaf up, and the index bits (bit l = 1 means the node is a right child). */
  path(index: number): { siblings: Digest[]; bits: number[] } {
    const siblings: Digest[] = [];
    const bits: number[] = [];
    let i = index;
    for (let l = 0; l < this.depth; l++) {
      siblings.push(this.node(l, i ^ 1));
      bits.push(i & 1);
      i >>= 1;
    }
    return { siblings, bits };
  }
}
