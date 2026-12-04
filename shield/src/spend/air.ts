import { P, add, mul } from "../field.js";
import {
  type Expr,
  t,
  tn,
  f,
  pub,
  c,
  plus,
  minus,
  times,
  power,
  sum,
  ONE,
} from "../stark/expr.js";
import type { Air } from "../stark/air.js";
import {
  WIDTH,
  DIGEST,
  RC,
  ROUNDS,
  ROUNDS_F_HALF,
  ROUNDS_P,
  M4,
  INTERNAL_DIAG_M1,
  permute,
} from "../poseidon2.js";
import {
  TAG_PK,
  TAG_CM,
  LIMB,
  LIMB_BITS,
  type Digest,
  type Note,
  ownerKey,
  splitValue,
  commitment,
  nullifier,
} from "./note.js";

/**
 * The spend circuit: 2 notes in, 2 notes out, one public deposit and one public withdrawal amount.
 * Deposits, private transfers, splits/merges and withdrawals all use it.
 *
 * Statement (public inputs):
 *   root, nf1, nf2, out1, out2 (8 elements each), pin_lo/hi, pout_lo/hi (28-bit limbs), token,
 *   rootNew (8), idx
 * Witness: for each input its spend key, note opening and Merkle path; for each output its note opening; the
 * sibling path of the next free leaf pair.
 * Relation:
 *   - input i with flag_i = 1 is a leaf of the tree with root `root`; flag_i = 0 forces its value to 0
 *   - nf_i = H(cm_i ‖ sk_i), where cm_i commits to pk_i = H(sk_i ‖ TAG_PK) (so only the key holder spends)
 *   - out_j = commitment of output j, whose limbs are range-checked to 28 bits
 *   - every note has `token`; Σ in + pin = Σ out + pout exactly (as integers, see the carry argument below)
 *   - tree update: leaves idx, idx + 1 (idx even) are empty under `root`, and setting them to out1, out2 gives
 *     `rootNew`. Two extra Poseidon tracks walk the same sibling path, one from H(0 ‖ 0) to `root`, one from
 *     H(out1 ‖ out2) to `rootNew`; the direction bits are the bits of idx / 2. The pool contract therefore
 *     stores only the root and the next index: no hashing on chain.
 *
 * Trace: one Poseidon2 permutation per 32-row block (row 0 = input, row r+1 = after round r). Blocks are
 * wired together at their last row; registers carry values that a region uses in several blocks.
 */

// trace columns
export const S = 0; // 16 Poseidon2 state lanes
export const SK = 16; // 8
export const CM = 24; // 8
export const ALO = 32;
export const AHI = 33;
export const TOK = 34;
export const FLAG = 35;
export const MB = 36; // Merkle direction bit
export const BLO = 37; // running balance, low limb
export const BHI = 38;
export const CY = 39; // final carry between limbs
export const RBL = 40; // range-check bits / accumulators
export const RBH = 41;
export const RAL = 42;
export const RAH = 43;
export const S2 = 44; // 16, tree-update track: new root
export const S3 = 60; // 16, tree-update track: old root
export const MB2 = 76; // direction bit of the tree-update path
export const IA = 77; // accumulates idx / 2 from the direction bits
export const NUM_TRACE = 78;

// fixed columns
export const FX_RC = 0; // 16
export const SF0 = 16;
export const SFULL = 17;
export const SPART = 18;
export const WCHAIN = 19;
export const WMERKLE = 20;
export const LPK = 21;
export const LCMT = 22;
export const LNF = 23;
export const CCM = 24;
export const CROOT = 25;
export const CNF1 = 26;
export const CNF2 = 27;
export const COUT1 = 28;
export const COUT2 = 29;
export const KREG = 30;
export const RIN = 31;
export const RTOK = 32;
export const ASGN = 33;
export const BKEEP = 34;
export const BROW0 = 35;
export const BFIN = 36;
export const RZ = 37;
export const RT = 38;
export const RE = 39;
export const WM2 = 40; // tree-update wiring (last row of track blocks 0..depth−2)
export const LLEAF = 41; // tree-update leaf block input (row 0)
export const PW = 42; // 2^(l−1) on the first row of tree-update level l
export const CRT = 43; // tree-update root captures
export const NUM_FIXED = 44;

// public inputs
export const PUB_ROOT = 0;
export const PUB_NF1 = 8;
export const PUB_NF2 = 16;
export const PUB_OUT1 = 24;
export const PUB_OUT2 = 32;
export const PUB_PIN_LO = 40;
export const PUB_PIN_HI = 41;
export const PUB_POUT_LO = 42;
export const PUB_POUT_HI = 43;
export const PUB_TOKEN = 44;
export const PUB_ROOT_NEW = 45;
export const PUB_IDX = 53;
export const NUM_PUBLIC = 54;

export const BLOCK = 32;

type BlockKind = "pk" | "t" | "cm" | "merkle" | "nf" | "out_t" | "out_cm";
interface Block {
  kind: BlockKind;
  region: number; // 0, 1 = inputs; 2, 3 = outputs
  level?: number; // Merkle level
}

export function blockPlan(depth: number): Block[] {
  const blocks: Block[] = [];
  for (const region of [0, 1]) {
    blocks.push({ kind: "pk", region }, { kind: "t", region }, { kind: "cm", region });
    for (let l = 0; l < depth; l++) blocks.push({ kind: "merkle", region, level: l });
    blocks.push({ kind: "nf", region });
  }
  for (const region of [2, 3]) blocks.push({ kind: "out_t", region }, { kind: "out_cm", region });
  return blocks;
}

export function traceLogN(depth: number): number {
  return Math.ceil(Math.log2(blockPlan(depth).length * BLOCK));
}

// ---------------------------------------------------------------------------------------------------------
// Poseidon2 as expressions

function externalExpr(x: Expr[]): Expr[] {
  const tt: Expr[] = new Array(WIDTH);
  for (let ch = 0; ch < 4; ch++)
    for (let r = 0; r < 4; r++)
      tt[4 * ch + r] = sum([0, 1, 2, 3].map((k) => times(c(M4[r][k]), x[4 * ch + k])));
  const out: Expr[] = new Array(WIDTH);
  for (let i = 0; i < 4; i++) {
    const s = sum([tt[i], tt[4 + i], tt[8 + i], tt[12 + i]]);
    for (let ch = 0; ch < 4; ch++) out[4 * ch + i] = plus(tt[4 * ch + i], s);
  }
  return out;
}

function internalExpr(x: Expr[]): Expr[] {
  const s = sum(x);
  return x.map((xi, i) => plus(s, times(c(INTERNAL_DIAG_M1[i]), xi)));
}

function poseidonConstraints(base: number): Expr[] {
  const st = Array.from({ length: WIDTH }, (_, i) => t(base + i));
  const nx = Array.from({ length: WIDTH }, (_, i) => tn(base + i));
  const rc = Array.from({ length: WIDTH }, (_, i) => f(FX_RC + i));
  const out: Expr[] = [];
  // round 0, preceded by the initial external layer
  const v = externalExpr(st);
  const y0 = externalExpr(v.map((vi, i) => power(plus(vi, rc[i]), 7)));
  for (let i = 0; i < WIDTH; i++) out.push(times(f(SF0), minus(nx[i], y0[i])));
  // external rounds
  const yF = externalExpr(st.map((si, i) => power(plus(si, rc[i]), 7)));
  for (let i = 0; i < WIDTH; i++) out.push(times(f(SFULL), minus(nx[i], yF[i])));
  // internal rounds
  const u = st.slice();
  u[0] = power(plus(st[0], rc[0]), 7);
  const yP = internalExpr(u);
  for (let i = 0; i < WIDTH; i++) out.push(times(f(SPART), minus(nx[i], yP[i])));
  return out;
}

// ---------------------------------------------------------------------------------------------------------

export function spendConstraints(): Expr[] {
  const out: Expr[] = [...poseidonConstraints(S), ...poseidonConstraints(S2), ...poseidonConstraints(S3)];
  const sel = (col: number, e: Expr): Expr => times(f(col), e);

  // block wiring at row 31 (current = output of this block, next = input of the next block)
  for (let i = 0; i < DIGEST; i++) out.push(sel(WCHAIN, minus(tn(S + i), t(S + i))));
  const b = tn(MB);
  for (let i = 0; i < DIGEST; i++)
    out.push(
      sel(
        WMERKLE,
        plus(times(minus(ONE, b), minus(tn(S + i), t(S + i))), times(b, minus(tn(S + DIGEST + i), t(S + i)))),
      ),
    );
  out.push(sel(WMERKLE, times(b, minus(b, ONE))));

  // block inputs at row 0
  for (let i = 0; i < DIGEST; i++) out.push(sel(LPK, minus(t(S + i), t(SK + i))));
  out.push(sel(LPK, minus(t(S + 8), c(TAG_PK))));
  for (let i = 9; i < WIDTH; i++) out.push(sel(LPK, t(S + i)));

  out.push(sel(LCMT, minus(t(S + 8), t(ALO))));
  out.push(sel(LCMT, minus(t(S + 9), t(AHI))));
  out.push(sel(LCMT, minus(t(S + 10), t(TOK))));
  out.push(sel(LCMT, minus(t(S + 11), c(TAG_CM))));
  for (let i = 12; i < WIDTH; i++) out.push(sel(LCMT, t(S + i)));

  for (let i = 0; i < DIGEST; i++) {
    out.push(sel(LNF, minus(t(S + i), t(CM + i))));
    out.push(sel(LNF, minus(t(S + DIGEST + i), t(SK + i))));
  }

  // captures at row 31
  for (let i = 0; i < DIGEST; i++) {
    out.push(sel(CCM, minus(t(CM + i), t(S + i))));
    out.push(sel(CROOT, times(t(FLAG), minus(t(S + i), pub(PUB_ROOT + i)))));
    out.push(sel(CNF1, minus(t(S + i), pub(PUB_NF1 + i))));
    out.push(sel(CNF2, minus(t(S + i), pub(PUB_NF2 + i))));
    out.push(sel(COUT1, minus(t(S + i), pub(PUB_OUT1 + i))));
    out.push(sel(COUT2, minus(t(S + i), pub(PUB_OUT2 + i))));
  }

  // registers are constant inside a region
  const regs = [...Array.from({ length: 8 }, (_, i) => SK + i), ...Array.from({ length: 8 }, (_, i) => CM + i), ALO, AHI, TOK, FLAG];
  for (const r of regs) out.push(sel(KREG, minus(tn(r), t(r))));

  // per-note checks
  out.push(sel(RIN, times(t(FLAG), minus(t(FLAG), ONE))));
  out.push(sel(RIN, times(minus(ONE, t(FLAG)), t(ALO))));
  out.push(sel(RIN, times(minus(ONE, t(FLAG)), t(AHI))));
  out.push(sel(RTOK, minus(t(TOK), pub(PUB_TOKEN))));

  // balance: running sums of (+inputs, −outputs) per limb
  out.push(sel(BKEEP, minus(minus(tn(BLO), t(BLO)), times(f(ASGN), t(ALO)))));
  out.push(sel(BKEEP, minus(minus(tn(BHI), t(BHI)), times(f(ASGN), t(AHI)))));
  out.push(sel(BROW0, t(BLO)));
  out.push(sel(BROW0, t(BHI)));
  // Final row. With 28-bit limbs: |blo + pin_lo − pout_lo| < 3·2^28 and |cy·2^28| ≤ 3·2^28, so the low
  // equation holds over the integers (6·2^28 < p); then |bhi + pin_hi − pout_hi + cy| < 3·2^28 + 3 < p, so the
  // high equation holds over the integers too, and Σin + pin = Σout + pout exactly.
  out.push(sel(BFIN, minus(plus(t(BLO), pub(PUB_PIN_LO)), plus(pub(PUB_POUT_LO), times(t(CY), c(LIMB))))));
  out.push(sel(BFIN, minus(plus(plus(t(BHI), pub(PUB_PIN_HI)), t(CY)), pub(PUB_POUT_HI))));
  let carry: Expr = ONE;
  for (let k = -3; k <= 3; k++) carry = times(carry, minus(t(CY), c(k)));
  out.push(sel(BFIN, carry));

  // tree update. Leaf block: track 2 hashes out1 ‖ out2, track 3 hashes 0 ‖ 0.
  for (let i = 0; i < DIGEST; i++) {
    out.push(sel(LLEAF, minus(t(S2 + i), pub(PUB_OUT1 + i))));
    out.push(sel(LLEAF, minus(t(S2 + DIGEST + i), pub(PUB_OUT2 + i))));
  }
  for (let i = 0; i < WIDTH; i++) out.push(sel(LLEAF, t(S3 + i)));
  // Level blocks: both tracks put their running node on the side the bit says, next to the same sibling.
  const b2 = tn(MB2);
  for (const T of [S2, S3])
    for (let i = 0; i < DIGEST; i++)
      out.push(
        sel(WM2, plus(times(minus(ONE, b2), minus(tn(T + i), t(T + i))), times(b2, minus(tn(T + DIGEST + i), t(T + i))))),
      );
  for (let i = 0; i < DIGEST; i++)
    out.push(
      sel(
        WM2,
        plus(times(minus(ONE, b2), minus(tn(S2 + DIGEST + i), tn(S3 + DIGEST + i))), times(b2, minus(tn(S2 + i), tn(S3 + i)))),
      ),
    );
  out.push(sel(WM2, times(b2, minus(b2, ONE))));
  for (let i = 0; i < DIGEST; i++) {
    out.push(sel(CRT, minus(t(S2 + i), pub(PUB_ROOT_NEW + i))));
    out.push(sel(CRT, minus(t(S3 + i), pub(PUB_ROOT + i))));
  }
  // idx = 2·Σ bit_l·2^(l−1): the bits are boolean (above) and fewer than 31, so this cannot wrap around p.
  out.push(sel(BKEEP, minus(minus(tn(IA), t(IA)), times(f(PW), t(MB2)))));
  out.push(sel(BROW0, t(IA)));
  out.push(sel(BFIN, minus(times(c(2), t(IA)), pub(PUB_IDX))));

  // 28-bit range checks of the output limbs (MSB first). Keep these the last 8 constraints: a test relies on it.
  out.push(sel(RZ, t(RAL)));
  out.push(sel(RZ, t(RAH)));
  out.push(sel(RT, minus(tn(RAL), plus(times(c(2), t(RAL)), t(RBL)))));
  out.push(sel(RT, minus(tn(RAH), plus(times(c(2), t(RAH)), t(RBH)))));
  out.push(sel(RT, times(t(RBL), minus(t(RBL), ONE))));
  out.push(sel(RT, times(t(RBH), minus(t(RBH), ONE))));
  out.push(sel(RE, minus(t(RAL), t(ALO))));
  out.push(sel(RE, minus(t(RAH), t(AHI))));

  return out;
}

// ---------------------------------------------------------------------------------------------------------

export function spendFixed(depth: number): Uint32Array[] {
  const logN = traceLogN(depth);
  const N = 1 << logN;
  const cols = Array.from({ length: NUM_FIXED }, () => new Uint32Array(N));
  const blocks = blockPlan(depth);
  const regionRows = new Map<number, [number, number]>(); // region → [first row, last row]
  blocks.forEach((blk, bi) => {
    const base = bi * BLOCK;
    const span = regionRows.get(blk.region);
    regionRows.set(blk.region, [span ? span[0] : base, base + BLOCK - 1]);
    // Poseidon rounds
    for (let r = 0; r < ROUNDS; r++) {
      for (let i = 0; i < WIDTH; i++) cols[FX_RC + i][base + r] = RC[r][i];
      if (r === 0) cols[SF0][base + r] = 1;
      else if (r < ROUNDS_F_HALF || r >= ROUNDS_F_HALF + ROUNDS_P) cols[SFULL][base + r] = 1;
      else cols[SPART][base + r] = 1;
    }
    const first = base;
    const last = base + BLOCK - 1;
    const isLastMerkle = blk.kind === "merkle" && blk.level === depth - 1;
    switch (blk.kind) {
      case "pk":
        cols[LPK][first] = 1;
        cols[WCHAIN][last] = 1;
        break;
      case "t":
        cols[WCHAIN][last] = 1;
        break;
      case "cm":
        cols[LCMT][first] = 1;
        cols[CCM][last] = 1;
        cols[WMERKLE][last] = 1;
        break;
      case "merkle":
        if (isLastMerkle) cols[CROOT][last] = 1;
        else cols[WMERKLE][last] = 1;
        break;
      case "nf":
        cols[LNF][first] = 1;
        cols[blk.region === 0 ? CNF1 : CNF2][last] = 1;
        break;
      case "out_t":
        cols[WCHAIN][last] = 1;
        cols[RZ][first] = 1;
        for (let r = 0; r < LIMB_BITS; r++) cols[RT][first + r] = 1;
        cols[RE][first + LIMB_BITS] = 1;
        break;
      case "out_cm":
        cols[LCMT][first] = 1;
        cols[blk.region === 2 ? COUT1 : COUT2][last] = 1;
        break;
    }
  });
  for (const [region, [r0, r1]] of regionRows) {
    for (let r = r0; r < r1; r++) cols[KREG][r] = 1;
    cols[RTOK][r0] = 1;
    cols[ASGN][r0] = region < 2 ? 1 : P - 1;
    if (region < 2) cols[RIN][r0] = 1;
  }
  for (let r = 0; r < N - 1; r++) cols[BKEEP][r] = 1;
  cols[BROW0][0] = 1;
  // tree-update tracks: block 0 = leaf pair, blocks 1..depth−1 = levels 1..depth−1
  if (depth > 31) throw new Error("depth too large for the index accumulator");
  cols[LLEAF][0] = 1;
  for (let l = 0; l < depth - 1; l++) cols[WM2][l * BLOCK + BLOCK - 1] = 1;
  for (let l = 1; l < depth; l++) cols[PW][l * BLOCK] = 2 ** (l - 1);
  cols[CRT][(depth - 1) * BLOCK + BLOCK - 1] = 1;
  cols[BFIN][N - 1] = 1;
  return cols;
}

export function spendAir(depth: number): Air {
  const logN = traceLogN(depth);
  const constraints = spendConstraints();
  return {
    id: `anyx-shield/spend-2x2/depth-${depth}/v2`,
    logN,
    numTrace: NUM_TRACE,
    numFixed: NUM_FIXED,
    numPublic: NUM_PUBLIC,
    constraints,
    fixedColumns: () => spendFixed(depth),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Witness

/** Value of the PW fixed column at row r. */
function fixedPwAt(r: number, depth: number): number {
  if (r % BLOCK !== 0) return 0;
  const l = r / BLOCK;
  return l >= 1 && l < depth ? 2 ** (l - 1) : 0;
}

export interface InputWitness {
  /** false = dummy input (value 0, no Merkle check). */
  real: boolean;
  sk: Digest;
  note: Note;
  path: { siblings: Digest[]; bits: number[] };
}

export interface OutputWitness {
  note: Note;
}

/** Where the two outputs go: the next free (even) leaf index and the siblings of its pair, levels 1..depth−1. */
export interface Insertion {
  index: number;
  siblings: Digest[];
}

export interface SpendStatement {
  root: Digest;
  rootNew: Digest;
  idx: number;
  nf: [Digest, Digest];
  out: [Digest, Digest];
  pin: bigint; // units deposited into the pool
  pout: bigint; // units leaving the pool (withdrawal + fees)
  token: number;
}

export function publicInputs(st: SpendStatement): number[] {
  const [pinLo, pinHi] = splitValue(st.pin);
  const [poutLo, poutHi] = splitValue(st.pout);
  return [
    ...st.root,
    ...st.nf[0],
    ...st.nf[1],
    ...st.out[0],
    ...st.out[1],
    pinLo,
    pinHi,
    poutLo,
    poutHi,
    st.token,
    ...st.rootNew,
    st.idx,
  ];
}

/**
 * Fills the tree-update tracks (S2, S3, MB2, IA) for outputs `out1`, `out2` going to `insertion`, checks that the
 * pair is empty under `root`, and returns the new root.
 */
export function writeTreeUpdate(T: Uint32Array[], depth: number, out1: Digest, out2: Digest, insertion: Insertion, root: Digest): Digest {
  const N = T[0].length;
  const blocks = blockPlan(depth).length;
  const { index: idx, siblings: isib } = insertion;
  if (!Number.isInteger(idx) || idx < 0 || idx % 2 !== 0 || idx + 2 > 2 ** depth) throw new Error("insertion index must be even and inside the tree");
  if (isib.length !== depth - 1) throw new Error(`insertion path needs ${depth - 1} siblings`);
  const run = (bi: number, input: number[], base: number): number[] => {
    const states: number[][] = [];
    permute(input, states);
    for (let r = 0; r < BLOCK; r++) for (let i = 0; i < WIDTH; i++) T[base + i][bi * BLOCK + r] = states[r][i];
    return states[BLOCK - 1].slice(0, DIGEST);
  };
  const zero = new Array(DIGEST).fill(0);
  let curNew = run(0, [...out1, ...out2], S2);
  let curOld = run(0, [...zero, ...zero], S3);
  T[MB2].fill(0);
  for (let l = 1; l < depth; l++) {
    const bit = (idx >>> l) & 1;
    const sib = isib[l - 1];
    T[MB2][l * BLOCK] = bit;
    curNew = run(l, bit ? [...sib, ...curNew] : [...curNew, ...sib], S2);
    curOld = run(l, bit ? [...sib, ...curOld] : [...curOld, ...sib], S3);
  }
  if (curOld.some((x, i) => x !== root[i])) throw new Error("the insertion pair is not empty under the root (stale tree?)");
  // unused track blocks still hold valid permutations (the round constraints apply in every block)
  const idle: number[][] = [];
  permute(new Array(WIDTH).fill(0), idle);
  for (let k = depth; k < blocks; k++)
    for (const base of [S2, S3])
      for (let r = 0; r < BLOCK; r++) for (let i = 0; i < WIDTH; i++) T[base + i][k * BLOCK + r] = idle[r][i];
  // IA[r + 1] = IA[r] + PW[r]·MB2[r], from IA[0] = 0
  T[IA][0] = 0;
  for (let r = 0; r < N - 1; r++) T[IA][r + 1] = T[IA][r] + fixedPwAt(r, depth) * T[MB2][r];
  if (2 * T[IA][N - 1] !== idx) throw new Error("index accumulator mismatch");
  return curNew;
}

export function buildSpendTrace(
  depth: number,
  inputs: [InputWitness, InputWitness],
  outputs: [OutputWitness, OutputWitness],
  pin: bigint,
  pout: bigint,
  root: Digest,
  insertion: Insertion,
  token: number,
): { trace: Uint32Array[]; statement: SpendStatement } {
  const N = 1 << traceLogN(depth);
  const T = Array.from({ length: NUM_TRACE }, () => new Uint32Array(N));
  const blocks = blockPlan(depth);

  const runBlock = (bi: number, input: number[], base = S): number[] => {
    const states: number[][] = [];
    permute(input, states);
    for (let r = 0; r < BLOCK; r++) for (let i = 0; i < WIDTH; i++) T[base + i][bi * BLOCK + r] = states[r][i];
    return states[BLOCK - 1].slice(0, DIGEST);
  };
  const setRegs = (r0: number, r1: number, values: Partial<Record<number, number>>): void => {
    for (const [col, v] of Object.entries(values)) for (let r = r0; r <= r1; r++) T[Number(col)][r] = v as number;
  };

  const nfs: Digest[] = [];
  const outs: Digest[] = [];
  let bi = 0;
  for (const region of [0, 1]) {
    const w = inputs[region];
    if (!w.real && w.note.value !== 0n) throw new Error("dummy inputs must have value 0");
    if (w.note.token !== token) throw new Error("input token mismatch");
    const pk = ownerKey(w.sk);
    if (w.real && pk.some((x, i) => x !== w.note.pk[i])) throw new Error("spend key does not own the input note");
    const [lo, hi] = splitValue(w.note.value);
    const regionStart = bi * BLOCK;
    const regionEnd = (bi + depth + 4) * BLOCK - 1;
    const regs: Record<number, number> = { [ALO]: lo, [AHI]: hi, [TOK]: token, [FLAG]: w.real ? 1 : 0 };
    w.sk.forEach((x, i) => (regs[SK + i] = x));

    runBlock(bi++, [...w.sk, TAG_PK, 0, 0, 0, 0, 0, 0, 0]);
    const tdig = runBlock(bi++, [...pk, ...w.note.rho]);
    let cur = runBlock(bi++, [...tdig, lo, hi, token, TAG_CM, 0, 0, 0, 0]);
    const cm = cur.slice();
    cm.forEach((x, i) => (regs[CM + i] = x));
    for (let l = 0; l < depth; l++) {
      const sib = w.path.siblings[l] ?? new Array(DIGEST).fill(0);
      const bit = w.path.bits[l] ?? 0;
      T[MB][bi * BLOCK] = bit;
      cur = runBlock(bi++, bit ? [...sib, ...cur] : [...cur, ...sib]);
    }
    if (w.real && cur.some((x, i) => x !== root[i])) throw new Error(`input ${region}: Merkle path does not lead to the root`);
    nfs.push(runBlock(bi++, [...cm, ...w.sk]));
    setRegs(regionStart, regionEnd, regs);
  }
  for (const region of [2, 3]) {
    const n = outputs[region - 2].note;
    if (n.token !== token) throw new Error("output token mismatch");
    const [lo, hi] = splitValue(n.value);
    const first = bi * BLOCK;
    const tdig = runBlock(bi++, [...n.pk, ...n.rho]);
    outs.push(runBlock(bi++, [...tdig, lo, hi, token, TAG_CM, 0, 0, 0, 0]));
    setRegs(first, first + 2 * BLOCK - 1, { [ALO]: lo, [AHI]: hi, [TOK]: token });
    // range-check bits, MSB first, and their accumulators
    let al = 0;
    let ah = 0;
    for (let r = 0; r < LIMB_BITS; r++) {
      const bl = (lo >>> (LIMB_BITS - 1 - r)) & 1;
      const bh = (hi >>> (LIMB_BITS - 1 - r)) & 1;
      T[RAL][first + r] = al;
      T[RAH][first + r] = ah;
      T[RBL][first + r] = bl;
      T[RBH][first + r] = bh;
      al = 2 * al + bl;
      ah = 2 * ah + bh;
    }
    T[RAL][first + LIMB_BITS] = al;
    T[RAH][first + LIMB_BITS] = ah;
  }
  if (bi !== blocks.length) throw new Error("block plan mismatch");

  const rootNew = writeTreeUpdate(T, depth, outs[0], outs[1], insertion, root);
  const idx = insertion.index;

  // running balance
  const fixed = spendFixed(depth);
  for (let r = 0; r < N - 1; r++) {
    T[BLO][r + 1] = add(T[BLO][r], mul(fixed[ASGN][r], T[ALO][r]));
    T[BHI][r + 1] = add(T[BHI][r], mul(fixed[ASGN][r], T[AHI][r]));
  }
  // carry, computed over the integers
  const limbs = (v: bigint) => splitValue(v);
  const inL = inputs.map((w) => limbs(w.note.value));
  const outL = outputs.map((o) => limbs(o.note.value));
  const [pinLo, pinHi] = limbs(pin);
  const [poutLo, poutHi] = limbs(pout);
  const xLo = inL[0][0] + inL[1][0] + pinLo - outL[0][0] - outL[1][0] - poutLo;
  if (xLo % LIMB !== 0) throw new Error("value is not conserved (low limb)");
  const cy = xLo / LIMB;
  const xHi = inL[0][1] + inL[1][1] + pinHi - outL[0][1] - outL[1][1] - poutHi + cy;
  if (xHi !== 0) throw new Error("value is not conserved");
  T[CY][N - 1] = cy < 0 ? P + cy : cy;

  const statement: SpendStatement = {
    root,
    rootNew,
    idx,
    nf: [nfs[0], nfs[1]],
    out: [outs[0], outs[1]],
    pin,
    pout,
    token,
  };
  // sanity: helpers agree with the trace
  for (const k of [0, 1]) {
    const cmk = commitment(inputs[k].note);
    const nfk = nullifier(cmk, inputs[k].sk);
    if (nfk.some((x, i) => x !== nfs[k][i])) throw new Error("nullifier helper mismatch");
  }
  for (const k of [0, 1]) if (commitment(outputs[k].note).some((x, i) => x !== outs[k][i])) throw new Error("commitment helper mismatch");
  return { trace: T, statement };
}
