import { P, type Fp4 } from "../field.js";
import { encodeU32s, encodeFp4s, encodeU64, concat, type Bytes } from "../hash.js";
import type { Layout, Proof, QueryOpening } from "./stark.js";
import type { Air, StarkParams } from "./air.js";

/**
 * Byte format of a proof, as the Solidity verifier reads it from calldata. Everything before the sibling stream has
 * a size fixed by the circuit and the parameters, so every offset is a constant: no length prefixes, no ABI
 * encoding. The stream runs to the end of the proof; its length depends on where the queries land.
 * Integers are big-endian; a base element is 4 bytes, an Fp4 element 16 (c0..c3); hashes 32.
 *
 *   traceRoot 32 | compRoot 32
 *   OOD:   traceZ[nT] | traceZW[nT] | fixedZ[nF] | compZ[K]                    (16 each)
 *   friRoots[layers] (32 each) | finalPoly[F] (16 each) | nonce (8)
 *   queries[Q], each:
 *     traceRow[nT] (4 each) | fixedRow[nF] (4 each) | compRow[K] (16 each) | per FRI layer: leaf[8] (16 each)
 *   siblings[*] (32 each): Merkle multiproof stream for trace, fixed, composition, then each FRI layer
 *     (shield/src/hash.ts multiOpen / multiVerify)
 *
 * The OOD block is byte-for-byte what the transcript absorbs, so the verifier hashes calldata directly.
 */

export interface ProofShape {
  nT: number;
  nF: number;
  K: number;
  logL: number;
  friLogSizes: number[];
  finalCoeffs: number;
  numQueries: number;
}

export function proofShape(air: Air, params: StarkParams, lay: Layout): ProofShape {
  return {
    nT: air.numTrace,
    nF: air.numFixed,
    K: lay.K,
    logL: lay.logL,
    friLogSizes: lay.friLogSizes,
    finalCoeffs: lay.finalCoeffs,
    numQueries: params.numQueries,
  };
}

export function oodBytes(s: ProofShape): number {
  return 16 * (2 * s.nT + s.nF + s.K);
}

export function queryBytes(s: ProofShape): number {
  return 4 * s.nT + 4 * s.nF + 16 * s.K + 128 * s.friLogSizes.length;
}

/** Bytes before the sibling stream: the part every proof of this shape shares. */
export function headBytes(s: ProofShape): number {
  return 64 + oodBytes(s) + 32 * s.friLogSizes.length + 16 * s.finalCoeffs + 8 + s.numQueries * queryBytes(s);
}

/** The most siblings a proof can need: one full path per query and tree (no sharing at all). */
export function maxSiblings(s: ProofShape): number {
  return s.numQueries * (3 * s.logL + s.friLogSizes.reduce((a, ls) => a + ls - 3, 0));
}

export function maxProofBytes(s: ProofShape): number {
  return headBytes(s) + 32 * maxSiblings(s);
}

export function serializeProof(p: Proof): Bytes {
  const parts: Bytes[] = [p.traceRoot, p.compRoot, encodeFp4s([...p.traceZ, ...p.traceZW, ...p.fixedZ, ...p.compZ])];
  parts.push(...p.friRoots, encodeFp4s(p.finalPoly), encodeU64(p.nonce));
  for (const q of p.queries) {
    parts.push(encodeU32s(q.traceRow), encodeU32s(q.fixedRow), encodeFp4s(q.compRow));
    for (const f of q.fri) parts.push(encodeFp4s(f.leaf));
  }
  parts.push(...p.siblings);
  return concat(...parts);
}

class Reader {
  o = 0;
  constructor(readonly b: Bytes) {}
  bytes(n: number): Bytes {
    if (this.o + n > this.b.length) throw new Error("proof too short");
    const r = this.b.slice(this.o, this.o + n);
    this.o += n;
    return r;
  }
  u32(): number {
    const b = this.bytes(4);
    const v = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    if (v >= P) throw new Error("field element out of range");
    return v;
  }
  fp4(): Fp4 {
    return [this.u32(), this.u32(), this.u32(), this.u32()];
  }
  u64(): bigint {
    let x = 0n;
    for (const v of this.bytes(8)) x = (x << 8n) | BigInt(v);
    return x;
  }
  hashes(n: number): Bytes[] {
    return Array.from({ length: n }, () => this.bytes(32));
  }
}

/** Strict parse: whole siblings only, within the maximum, every field element canonical (< p). */
export function deserializeProof(bytes: Bytes, s: ProofShape): Proof {
  const head = headBytes(s);
  if (bytes.length < head || (bytes.length - head) % 32 !== 0 || bytes.length > maxProofBytes(s))
    throw new Error(`proof must be ${head} bytes plus whole 32-byte siblings (at most ${maxProofBytes(s)}), got ${bytes.length}`);
  const r = new Reader(bytes);
  const many = <T>(n: number, f: () => T): T[] => Array.from({ length: n }, f);
  const traceRoot = r.bytes(32);
  const compRoot = r.bytes(32);
  const traceZ = many(s.nT, () => r.fp4());
  const traceZW = many(s.nT, () => r.fp4());
  const fixedZ = many(s.nF, () => r.fp4());
  const compZ = many(s.K, () => r.fp4());
  const friRoots = r.hashes(s.friLogSizes.length);
  const finalPoly = many(s.finalCoeffs, () => r.fp4());
  const nonce = r.u64();
  const queries: QueryOpening[] = many(s.numQueries, () => ({
    traceRow: many(s.nT, () => r.u32()),
    fixedRow: many(s.nF, () => r.u32()),
    compRow: many(s.K, () => r.fp4()),
    fri: s.friLogSizes.map(() => ({ leaf: many(8, () => r.fp4()) })),
  }));
  const siblings = r.hashes((bytes.length - head) / 32);
  return { traceRoot, compRoot, traceZ, traceZW, fixedZ, compZ, friRoots, finalPoly, nonce, queries, siblings };
}
