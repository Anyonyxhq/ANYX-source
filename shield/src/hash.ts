import { keccak_256 } from "@noble/hashes/sha3.js";
import { P, type Fp4 } from "./field.js";

/**
 * Byte encodings, the Fiat–Shamir transcript and keccak Merkle trees. The Solidity verifier mirrors every
 * byte of this file, so the formats are deliberately plain:
 *
 * - a base element is 4 bytes, big-endian;
 * - an Fp4 element is its 4 coefficients c0..c3, 16 bytes;
 * - a Merkle leaf is keccak256(encoded values), an inner node keccak256(left ‖ right).
 */

export type Bytes = Uint8Array;

export function keccak(...parts: Bytes[]): Bytes {
  if (parts.length === 1) return keccak_256(parts[0]);
  return keccak_256(concat(...parts));
}

export function concat(...parts: Bytes[]): Bytes {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function encodeU32s(xs: ArrayLike<number>): Bytes {
  const out = new Uint8Array(xs.length * 4);
  for (let i = 0; i < xs.length; i++) {
    const v = xs[i];
    out[4 * i] = v >>> 24;
    out[4 * i + 1] = (v >>> 16) & 0xff;
    out[4 * i + 2] = (v >>> 8) & 0xff;
    out[4 * i + 3] = v & 0xff;
  }
  return out;
}

export function encodeFp4s(xs: Fp4[]): Bytes {
  const flat: number[] = [];
  for (const x of xs) flat.push(x[0], x[1], x[2], x[3]);
  return encodeU32s(flat);
}

export function encodeU64(x: bigint): Bytes {
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

function readU64(b: Bytes, o: number): bigint {
  let x = 0n;
  for (let i = 0; i < 8; i++) x = (x << 8n) | BigInt(b[o + i]);
  return x;
}

function readU32(b: Bytes, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

export function toHex(b: Bytes): string {
  return "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function leadingZeroBits(b: Bytes): number {
  let n = 0;
  for (const byte of b) {
    if (byte === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(byte) - 24;
  }
  return n;
}

// ---------------------------------------------------------------------------------------------------------
// Transcript

export class Transcript {
  state: Bytes;

  constructor(seed: Bytes) {
    this.state = keccak(seed);
  }

  absorb(data: Bytes): void {
    this.state = keccak(this.state, data);
  }

  squeeze(): Bytes {
    this.state = keccak(this.state);
    return this.state;
  }

  /** Four 64-bit words of one squeeze, each reduced mod p (bias < 2^-32 per coefficient). */
  sampleFp4(): Fp4 {
    const s = this.squeeze();
    const p = BigInt(P);
    return [0, 8, 16, 24].map((o) => Number(readU64(s, o) % p)) as Fp4;
  }

  /** `count` indices in [0, 2^log), 8 per squeeze, each the low `log` bits of a big-endian uint32. */
  sampleIndices(count: number, log: number): number[] {
    const out: number[] = [];
    const mask = log >= 32 ? 0xffffffff : (1 << log) - 1;
    while (out.length < count) {
      const s = this.squeeze();
      for (let o = 0; o < 32 && out.length < count; o += 4) out.push((readU32(s, o) & mask) >>> 0);
    }
    return out;
  }

  /** Proof of work: a nonce such that keccak(state ‖ nonce) starts with `bits` zero bits; then absorbed. */
  grind(bits: number): bigint {
    if (bits === 0) {
      this.absorb(encodeU64(0n));
      return 0n;
    }
    for (let nonce = 0n; ; nonce++) {
      if (leadingZeroBits(keccak(this.state, encodeU64(nonce))) >= bits) {
        this.absorb(encodeU64(nonce));
        return nonce;
      }
    }
  }

  checkGrind(bits: number, nonce: bigint): boolean {
    const ok = bits === 0 || leadingZeroBits(keccak(this.state, encodeU64(nonce))) >= bits;
    this.absorb(encodeU64(nonce));
    return ok;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Merkle trees (power-of-two number of leaves)

export class MerkleTree {
  /** layers[0] = leaf hashes, layers[last] = [root] */
  readonly layers: Bytes[][];

  constructor(leafHashes: Bytes[]) {
    const n = leafHashes.length;
    if (n === 0 || (n & (n - 1)) !== 0) throw new Error("Merkle tree needs a power-of-two number of leaves");
    this.layers = [leafHashes];
    let cur = leafHashes;
    while (cur.length > 1) {
      const next: Bytes[] = new Array(cur.length >> 1);
      for (let i = 0; i < next.length; i++) next[i] = keccak(cur[2 * i], cur[2 * i + 1]);
      this.layers.push(next);
      cur = next;
    }
  }

  get root(): Bytes {
    return this.layers[this.layers.length - 1][0];
  }

  get depth(): number {
    return this.layers.length - 1;
  }

  /** Sibling hashes from the leaf level up. */
  path(index: number): Bytes[] {
    const out: Bytes[] = [];
    for (let l = 0; l < this.depth; l++) {
      out.push(this.layers[l][index ^ 1]);
      index >>= 1;
    }
    return out;
  }
}

export function verifyPath(root: Bytes, leafHash: Bytes, index: number, path: Bytes[]): boolean {
  let h = leafHash;
  for (const sib of path) {
    h = index & 1 ? keccak(sib, h) : keccak(h, sib);
    index >>= 1;
  }
  return equalBytes(h, root);
}

export function equalBytes(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
