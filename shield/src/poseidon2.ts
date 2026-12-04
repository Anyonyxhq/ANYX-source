import { P, mul, add, reduce } from "./field.js";
import { keccak, concat, encodeU32s } from "./hash.js";

/**
 * Poseidon2 permutation over BabyBear, width 16, S-box x^7 (gcd(7, p−1) = 1).
 *
 * Rounds: 4 external (full) + 23 internal (partial) + 4 external = 31, plus the initial external linear
 * layer. The Poseidon2 paper's 128-bit instance for this field and width uses 13 internal rounds; we use 23
 * so a permutation fills exactly one 32-row block of the circuit, which also adds 10 rounds of margin.
 *
 * - External layer M_E = circ(2·M4, M4, M4, M4) with the paper's M4.
 * - Internal layer M_I = J + diag(μ − 1): y_i = Σx + (μ_i − 1)·x_i. μ is fixed in INTERNAL_DIAG and checked by
 *   test/spend.test.ts: M_I is invertible and the characteristic polynomials of M_I^k, k = 1..32, are
 *   irreducible of degree 16, which rules out infinitely long invariant subspace trails.
 * - Round constants are derived from keccak256 of a public label (nothing up our sleeve), see `roundConstants`.
 *
 * Compression for Merkle trees and commitments: compress(a ‖ b) = Permute(a ‖ b)[0..8] (truncated
 * permutation), 16 elements in, 8 out. Eight BabyBear elements carry ~248 bits, ~124 bits of collision
 * resistance.
 */

export const WIDTH = 16;
export const ROUNDS_F_HALF = 4;
export const ROUNDS_P = 23;
export const ROUNDS = 2 * ROUNDS_F_HALF + ROUNDS_P; // 31
export const DIGEST = 8;

export const M4 = [
  [5, 7, 1, 3],
  [4, 6, 1, 1],
  [1, 3, 5, 7],
  [1, 1, 4, 6],
];

/**
 * μ_i for the internal layer: candidate #5 of scripts/search-internal-diag.ts (keccak-derived, the first
 * that passes the subspace-trail check). Verified again in the test suite.
 */
export const INTERNAL_DIAG: number[] = [
  953641401, 855960108, 53023379, 1473359709, 1112335608, 1036677644, 1354810084, 1231312398, 812679062,
  688568692, 1967924761, 1968304665, 832716774, 693807330, 1226958100, 1857322145,
];

/** μ_i − 1, the per-lane factor in y_i = Σx + (μ_i − 1)·x_i. */
export const INTERNAL_DIAG_M1: number[] = INTERNAL_DIAG.map((m) => (m + P - 1) % P);

export const ROUND_LABEL = "QV-SHIELD/poseidon2/babybear-16/v1";

/** rc[r][i]: constant for round r (0..30), lane i. Internal rounds only use lane 0 (others are 0). */
export const RC: number[][] = roundConstants();

function roundConstants(): number[][] {
  const out: number[][] = [];
  for (let r = 0; r < ROUNDS; r++) {
    const row: number[] = [];
    const internal = r >= ROUNDS_F_HALF && r < ROUNDS_F_HALF + ROUNDS_P;
    for (let i = 0; i < WIDTH; i++) {
      if (internal && i > 0) {
        row.push(0);
        continue;
      }
      row.push(sampleConstant(`${ROUND_LABEL}/rc`, r, i));
    }
    out.push(row);
  }
  return out;
}

/** Uniform element from keccak(label ‖ r ‖ i ‖ ctr), rejecting values ≥ p (no modulo bias). */
export function sampleConstant(label: string, r: number, i: number): number {
  const tag = new TextEncoder().encode(label);
  for (let ctr = 0; ; ctr++) {
    const h = keccak(concat(tag, encodeU32s([r, i, ctr])));
    const v = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 1; // 31 bits
    if (v < P) return v;
  }
}

// ---------------------------------------------------------------------------------------------------------

export function sbox(x: number): number {
  const x2 = mul(x, x);
  const x3 = mul(x2, x);
  const x6 = mul(x3, x3);
  return mul(x6, x);
}

/** y = M4 · x for one 4-lane chunk. */
function m4(x0: number, x1: number, x2: number, x3: number, out: number[], o: number): void {
  for (let r = 0; r < 4; r++) {
    const m = M4[r];
    out[o + r] = (m[0] * x0 + m[1] * x1 + m[2] * x2 + m[3] * x3) % P; // < 22·2^31, exact
  }
}

/** External linear layer M_E = circ(2·M4, M4, M4, M4): y = M4·chunk + Σ_chunks M4·chunk. */
export function externalLayer(s: number[]): number[] {
  const t = new Array<number>(WIDTH);
  for (let c = 0; c < 4; c++) m4(s[4 * c], s[4 * c + 1], s[4 * c + 2], s[4 * c + 3], t, 4 * c);
  const out = new Array<number>(WIDTH);
  for (let i = 0; i < 4; i++) {
    const sum = (t[i] + t[4 + i] + t[8 + i] + t[12 + i]) % P;
    for (let c = 0; c < 4; c++) out[4 * c + i] = add(t[4 * c + i], sum);
  }
  return out;
}

export function internalLayer(s: number[]): number[] {
  let sum = 0;
  for (let i = 0; i < WIDTH; i++) sum += s[i];
  sum %= P;
  const out = new Array<number>(WIDTH);
  for (let i = 0; i < WIDTH; i++) out[i] = add(sum, mul(INTERNAL_DIAG_M1[i], s[i]));
  return out;
}

export function isExternalRound(r: number): boolean {
  return r < ROUNDS_F_HALF || r >= ROUNDS_F_HALF + ROUNDS_P;
}

/** One round r applied to state s (the initial external layer is applied separately, before round 0). */
export function round(s: number[], r: number): number[] {
  const rc = RC[r];
  if (isExternalRound(r)) {
    const t = new Array<number>(WIDTH);
    for (let i = 0; i < WIDTH; i++) t[i] = sbox(add(s[i], rc[i]));
    return externalLayer(t);
  }
  const t = s.slice();
  t[0] = sbox(add(s[0], rc[0]));
  return internalLayer(t);
}

/** Full permutation. Also returns every intermediate state when `trace` is given (32 states). */
export function permute(input: number[], trace?: number[][]): number[] {
  if (input.length !== WIDTH) throw new Error("Poseidon2 input must have 16 elements");
  let s = input.map((x) => reduce(x));
  trace?.push(s);
  s = externalLayer(s);
  for (let r = 0; r < ROUNDS; r++) {
    s = round(s, r);
    trace?.push(s);
  }
  return s;
}

/** Truncated-permutation compression: 16 elements → 8. */
export function compress(input: number[]): number[] {
  return permute(input).slice(0, DIGEST);
}

export function compress2(a: number[], b: number[]): number[] {
  if (a.length !== DIGEST || b.length !== DIGEST) throw new Error("compress2 needs two 8-element halves");
  return compress([...a, ...b]);
}
