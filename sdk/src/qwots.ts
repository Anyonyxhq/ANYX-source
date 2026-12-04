/**
 * QWOTS-K256 v1: hash-based post-quantum signatures (WOTS+ one-time keys under an XMSS-style Merkle tree).
 * Bit-for-bit identical to contracts/src/pq/QWOTS.sol. See that file for the spec.
 *
 * Key material derives from a 32-byte master secret:
 *   skSeed  = keccak256("QWOTS/sk"  ‖ master ‖ uint256 epoch)
 *   pubSeed = keccak256("QWOTS/pub" ‖ master ‖ uint256 epoch)
 *   sk(leaf, i) = keccak256(skSeed ‖ uint256(leaf << 8 | i))
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, hexToBytes } from "@noble/hashes/utils.js";

export type Hex = `0x${string}`;

export const LEN = 67;
export const W_MAX = 15;
export const SIG_BYTES = LEN * 32; // 2144
export const DEFAULT_HEIGHT = 10; // 1024 one-time keys per tree

const enc = new TextEncoder();

export const toHex = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
export const fromHex = (h: string): Uint8Array => hexToBytes(h.startsWith("0x") ? h.slice(2) : h);

export function u256(n: bigint | number): Uint8Array {
  let v = BigInt(n);
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** tweak(type, a, b, c) = type << 248 | a << 32 | b << 16 | c, as 32 big-endian bytes. */
export function tweak(t: number, a: number, b: number, c: number): Uint8Array {
  const tw = new Uint8Array(32);
  tw[0] = t;
  tw[24] = (a >>> 24) & 0xff;
  tw[25] = (a >>> 16) & 0xff;
  tw[26] = (a >>> 8) & 0xff;
  tw[27] = a & 0xff;
  tw[28] = (b >>> 8) & 0xff;
  tw[29] = b & 0xff;
  tw[30] = (c >>> 8) & 0xff;
  tw[31] = c & 0xff;
  return tw;
}

/** Hashes for one tree. Holds a reusable 96-byte buffer: pubSeed ‖ tweak ‖ x. */
class Hasher {
  private buf = new Uint8Array(96);
  constructor(readonly pubSeed: Uint8Array) {
    this.buf.set(pubSeed, 0);
  }
  chain(x: Uint8Array, leaf: number, chainIdx: number, start: number, steps: number): Uint8Array {
    let v = x;
    for (let j = start; j < start + steps; j++) {
      this.buf.set(tweak(0, leaf, chainIdx, j), 32);
      this.buf.set(v, 64);
      v = keccak_256(this.buf);
    }
    return v;
  }
  digest(leaf: number, message: Uint8Array): Uint8Array {
    return keccak_256(concatBytes(this.pubSeed, tweak(3, leaf, 0, 0), message));
  }
  leaf(leaf: number, pks: Uint8Array[]): Uint8Array {
    return keccak_256(concatBytes(this.pubSeed, tweak(1, leaf, 0, 0), ...pks));
  }
  node(level: number, index: number, l: Uint8Array, r: Uint8Array): Uint8Array {
    return keccak_256(concatBytes(this.pubSeed, tweak(2, index, level, 0), l, r));
  }
}

/** The 67 base-16 digits signed for `message` at `leaf`: 64 message nibbles + 3 checksum nibbles. */
export function digits(pubSeed: Uint8Array, leaf: number, message: Uint8Array): number[] {
  const d = new Hasher(pubSeed).digest(leaf, message);
  const out: number[] = [];
  let csum = 0;
  for (let i = 0; i < 32; i++) {
    out.push(d[i] >> 4, d[i] & 15);
  }
  for (let i = 0; i < 64; i++) csum += 15 - out[i];
  out.push((csum >> 8) & 15, (csum >> 4) & 15, csum & 15);
  return out;
}

export interface TreeKeys {
  epoch: number;
  height: number;
  skSeed: Uint8Array;
  pubSeed: Uint8Array;
  /** levels[0] = leaves (2^height), levels[height] = [root] */
  levels: Uint8Array[][];
}

export function deriveSeeds(master: Uint8Array, epoch: number) {
  const e = u256(epoch);
  return {
    skSeed: keccak_256(concatBytes(enc.encode("QWOTS/sk"), master, e)),
    pubSeed: keccak_256(concatBytes(enc.encode("QWOTS/pub"), master, e)),
  };
}

function secret(skSeed: Uint8Array, leaf: number, i: number): Uint8Array {
  return keccak_256(concatBytes(skSeed, u256((BigInt(leaf) << 8n) | BigInt(i))));
}

/** Compressed one-time public key of `leaf`. ~1,005 keccak calls. */
export function leafHash(skSeed: Uint8Array, pubSeed: Uint8Array, leaf: number): Uint8Array {
  const h = new Hasher(pubSeed);
  const pks: Uint8Array[] = [];
  for (let i = 0; i < LEN; i++) pks.push(h.chain(secret(skSeed, leaf, i), leaf, i, 0, W_MAX));
  return h.leaf(leaf, pks);
}

/**
 * Generates a whole tree. Height 10 means about 1.03M keccak calls (a few seconds in a browser).
 * Pass `leaves` from a cache to skip the expensive part.
 */
export function generateTree(
  master: Uint8Array,
  epoch: number,
  height = DEFAULT_HEIGHT,
  opts: { leaves?: Uint8Array[]; onProgress?: (done: number, total: number) => void } = {},
): TreeKeys {
  const { skSeed, pubSeed } = deriveSeeds(master, epoch);
  const n = 1 << height;
  let leaves = opts.leaves;
  if (!leaves || leaves.length !== n) {
    leaves = [];
    for (let l = 0; l < n; l++) {
      leaves.push(leafHash(skSeed, pubSeed, l));
      if (opts.onProgress && (l & 31) === 31) opts.onProgress(l + 1, n);
    }
  }
  const h = new Hasher(pubSeed);
  const levels: Uint8Array[][] = [leaves];
  for (let lv = 1; lv <= height; lv++) {
    const prev = levels[lv - 1];
    const cur: Uint8Array[] = [];
    for (let j = 0; j < prev.length / 2; j++) cur.push(h.node(lv, j, prev[2 * j], prev[2 * j + 1]));
    levels.push(cur);
  }
  return { epoch, height, skSeed, pubSeed, levels };
}

export const rootOf = (t: TreeKeys): Uint8Array => t.levels[t.height][0];

/** Signature body: 67 chain values ‖ Merkle path (leaf level first). */
export function signBody(t: TreeKeys, leaf: number, message: Uint8Array): Uint8Array {
  if (leaf < 0 || leaf >= 1 << t.height) throw new Error("leaf out of range");
  const h = new Hasher(t.pubSeed);
  const d = digits(t.pubSeed, leaf, message);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < LEN; i++) parts.push(h.chain(secret(t.skSeed, leaf, i), leaf, i, 0, d[i]));
  let idx = leaf;
  for (let lv = 0; lv < t.height; lv++) {
    parts.push(t.levels[lv][idx ^ 1]);
    idx >>= 1;
  }
  return concatBytes(...parts);
}

/** Recomputes the root from a body (same algorithm as the contract). */
export function rootFromBody(pubSeed: Uint8Array, leaf: number, message: Uint8Array, body: Uint8Array): Uint8Array {
  if (body.length <= SIG_BYTES || (body.length - SIG_BYTES) % 32 !== 0) throw new Error("bad body length");
  const h = new Hasher(pubSeed);
  const d = digits(pubSeed, leaf, message);
  const pks: Uint8Array[] = [];
  for (let i = 0; i < LEN; i++) {
    pks.push(h.chain(body.subarray(i * 32, i * 32 + 32), leaf, i, d[i], W_MAX - d[i]));
  }
  let node = h.leaf(leaf, pks);
  const height = (body.length - SIG_BYTES) / 32;
  let idx = leaf;
  for (let lv = 1; lv <= height; lv++) {
    const sib = body.subarray(SIG_BYTES + (lv - 1) * 32, SIG_BYTES + lv * 32);
    const parent = idx >>> 1;
    node = idx & 1 ? h.node(lv, parent, sib, node) : h.node(lv, parent, node, sib);
    idx = parent;
  }
  return node;
}

export function verify(pubSeed: Uint8Array, root: Uint8Array, leaf: number, message: Uint8Array, body: Uint8Array) {
  return bytesToHex(rootFromBody(pubSeed, leaf, message, body)) === bytesToHex(root);
}

/** Quantum Account signature, master key: 0x00 ‖ uint32 leaf ‖ body */
export function accountSignature(t: TreeKeys, leaf: number, message: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([0]), u32(leaf), signBody(t, leaf, message));
}

/** Quantum Account signature, session key: 0x01 ‖ uint32 leaf ‖ sessionRoot ‖ body */
export function sessionSignature(t: TreeKeys, leaf: number, message: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array([1]), u32(leaf), rootOf(t), signBody(t, leaf, message));
}

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

/** Serialize only the leaves (32 bytes × 2^h), everything else is cheap to recompute. */
export const exportLeaves = (t: TreeKeys): string => bytesToHex(concatBytes(...t.levels[0]));
export function importLeaves(hex: string): Uint8Array[] {
  const all = fromHex(hex);
  const out: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += 32) out.push(all.slice(i, i + 32));
  return out;
}
