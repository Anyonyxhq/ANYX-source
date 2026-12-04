import type { Expr } from "./expr.js";

/**
 * An algebraic intermediate representation.
 *
 * Every constraint is enforced on every row of the trace domain ⟨ω_N⟩, cyclically: the "next" row of row
 * N−1 is row 0. Constraints that must hold only on some rows are multiplied by a fixed selector column that
 * is zero elsewhere (including on the wrap-around row). So a single vanishing polynomial Z(x) = x^N − 1
 * divides every constraint, which keeps the verifier small.
 */
export interface Air {
  /** Stable identifier, absorbed into the transcript. */
  readonly id: string;
  /** log2 of the trace length N. */
  readonly logN: number;
  readonly numTrace: number;
  readonly numFixed: number;
  readonly numPublic: number;
  readonly constraints: Expr[];
  /** Fixed (preprocessed) columns over the trace domain, each of length N. */
  fixedColumns(): Uint32Array[];
}

export interface StarkParams {
  /** log2 of the blowup factor (LDE size / trace size). */
  logBlowup: number;
  numQueries: number;
  grindingBits: number;
  /** log2 of the FRI folding arity. */
  friLogArity: number;
  /** Stop folding once the degree bound is at most this; the remaining polynomial is sent in clear. */
  friFinalDegree: number;
}

/**
 * Default: blowup 16, 37 queries, 16 bits of grinding → about 37·4 + 16 = 164 bits under the usual
 * (conjectured) FRI soundness bound. Folding by 8 down to a final polynomial of degree < 32. Openings are
 * batched per tree (Merkle multiproof), which keeps the proof under 80 KiB at this level.
 */
export const DEFAULT_PARAMS: StarkParams = {
  logBlowup: 4,
  numQueries: 37,
  grindingBits: 16,
  friLogArity: 3,
  friFinalDegree: 32,
};

export function conjecturedSecurityBits(p: StarkParams): number {
  return p.numQueries * p.logBlowup + p.grindingBits;
}
