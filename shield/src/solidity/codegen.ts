import { P, W, GENERATOR, inv, pow, rootOfUnity } from "../field.js";
import { keccak, toHex } from "../hash.js";
import { topo, type Expr } from "../stark/expr.js";
import type { Setup } from "../stark/stark.js";
import { proofShape, headBytes, maxProofBytes, oodBytes, queryBytes } from "../stark/serialize.js";

/**
 * Solidity code generation for the on-chain verifier.
 *
 *  - `emitAirEval`  : the circuit's constraints evaluated at the out-of-domain point z, folded with α.
 *                     Straight-line Yul generated from the constraint DAG (the same DAG the prover uses).
 *  - `emitVerifier` : the STARK verifier (transcript, composition check, DEEP, FRI) with every size and
 *                     offset of this circuit baked in as a constant. Its AIR evaluators are deployed
 *                     separately and pinned by runtime code hash, so they cannot be mismatched.
 *
 * Fp4 elements are packed into one word: coefficient c_i in bits [64·i, 64·i + 64), always reduced (< p).
 * Both contracts are pure functions of the circuit; the TypeScript verifier is the reference they follow.
 */

const M64 = "0xffffffffffffffff";

/** Yul helpers shared by both contracts. Every function returns reduced values. */
function yulFieldHelpers(): string {
  return `
      function pk(c0, c1, c2, c3) -> r {
        r := or(or(c0, shl(64, c1)), or(shl(128, c2), shl(192, c3)))
      }
      function add4(a, b) -> r {
        r := pk(
          addmod(and(a, ${M64}), and(b, ${M64}), ${P}),
          addmod(and(shr(64, a), ${M64}), and(shr(64, b), ${M64}), ${P}),
          addmod(and(shr(128, a), ${M64}), and(shr(128, b), ${M64}), ${P}),
          addmod(shr(192, a), shr(192, b), ${P})
        )
      }
      function sub4(a, b) -> r {
        r := pk(
          addmod(and(a, ${M64}), sub(${P}, and(b, ${M64})), ${P}),
          addmod(and(shr(64, a), ${M64}), sub(${P}, and(shr(64, b), ${M64})), ${P}),
          addmod(and(shr(128, a), ${M64}), sub(${P}, and(shr(128, b), ${M64})), ${P}),
          addmod(shr(192, a), sub(${P}, shr(192, b)), ${P})
        )
      }
      function scale4(s, a) -> r {
        r := pk(
          mulmod(s, and(a, ${M64}), ${P}),
          mulmod(s, and(shr(64, a), ${M64}), ${P}),
          mulmod(s, and(shr(128, a), ${M64}), ${P}),
          mulmod(s, shr(192, a), ${P})
        )
      }
      // (a0 + a1·x + a2·x² + a3·x³)(b0 + …) mod x⁴ − ${W}; every partial sum stays far below 2^256
      function mul4(a, b) -> r {
        let a0 := and(a, ${M64})
        let a1 := and(shr(64, a), ${M64})
        let a2 := and(shr(128, a), ${M64})
        let a3 := shr(192, a)
        let b0 := and(b, ${M64})
        let b1 := and(shr(64, b), ${M64})
        let b2 := and(shr(128, b), ${M64})
        let b3 := shr(192, b)
        r := mod(add(mul(a0, b0), mul(${W}, add(add(mul(a1, b3), mul(a2, b2)), mul(a3, b1)))), ${P})
        r := or(r, shl(64, mod(add(add(mul(a0, b1), mul(a1, b0)), mul(${W}, add(mul(a2, b3), mul(a3, b2)))), ${P})))
        r := or(r, shl(128, mod(add(add(add(mul(a0, b2), mul(a1, b1)), mul(a2, b0)), mul(${W}, mul(a3, b3))), ${P})))
        r := or(r, shl(192, mod(add(add(add(mul(a0, b3), mul(a1, b2)), mul(a2, b1)), mul(a3, b0)), ${P})))
      }`;
}

// ---------------------------------------------------------------------------------------------------------
// AIR evaluator

/**
 * Calldata of the evaluator: alpha (32 bytes, packed Fp4) | publics (4 bytes each) | OOD block.
 * Returns Σ α^i·C_i(z) as one packed Fp4 word.
 */
export interface AirEvalChunk {
  name: string;
  /** Constraints [start, end) of the AIR; the contract returns Σ_{i<end−start} α^i·C_{start+i}(z). */
  start: number;
  end: number;
  source: string;
  statements: number;
}

/**
 * Splits the constraints over as many evaluator contracts as needed to keep each one well below the 24 KiB
 * code size limit (EIP-170). About 20 bytes of code per generated statement at optimizer_runs = 1.
 */
export function emitAirEvals(s: Setup, baseName: string, maxStatements = 850): AirEvalChunk[] {
  const n = s.air.constraints.length;
  for (let k = 1; k <= n; k++) {
    const bounds = Array.from({ length: k + 1 }, (_, i) => Math.round((i * n) / k));
    const chunks = bounds.slice(0, -1).map((start, i) => {
      const end = bounds[i + 1];
      const name = k === 1 ? baseName : `${baseName}${i}`;
      const { source, statements } = emitAirEval(s, name, start, end);
      return { name, start, end, source, statements };
    });
    if (chunks.every((c) => c.statements <= maxStatements)) return chunks;
  }
  throw new Error("a single constraint is too large for one contract");
}

export function emitAirEval(s: Setup, contractName: string, start = 0, end = s.air.constraints.length): { source: string; statements: number } {
  const { air } = s;
  const nT = air.numTrace;
  const offPub = 32;
  const offOod = 32 + 4 * air.numPublic;
  const callLen = offOod + 16 * (2 * nT + air.numFixed + s.layout.K);

  // dedupe leaves by meaning (the DAG shares arithmetic nodes by reference, leaves are often re-created)
  const constraints = air.constraints.slice(start, end);
  const order = topo(constraints);
  const canon = new Map<Expr, Expr>();
  const leafKey = (e: Expr): string | null =>
    e.op === "trace" ? `t${e.col}${e.next ? "n" : ""}` : e.op === "fixed" ? `f${e.col}` : e.op === "pub" ? `p${e.idx}` : e.op === "const" ? `c${e.v}` : null;
  const byKey = new Map<string, Expr>();
  for (const e of order) {
    const k = leafKey(e);
    if (k === null) continue;
    if (!byKey.has(k)) byKey.set(k, e);
    canon.set(e, byKey.get(k)!);
  }
  const C = (e: Expr): Expr => canon.get(e) ?? e;
  // leaves first (they depend on nothing), then the arithmetic nodes in topological order
  const leaves = [...byKey.values()];
  const nodes = [...leaves, ...order.filter((e) => leafKey(e) === null)];
  // children of non-leaf nodes, canonicalized
  const kids = (e: Expr): Expr[] =>
    e.op === "add" || e.op === "sub" || e.op === "mul" ? [C(e.a), C(e.b)] : e.op === "neg" || e.op === "pow" ? [C(e.a)] : [];

  // type: base (one field element) or ext (packed Fp4)
  const isBase = new Map<Expr, boolean>();
  for (const e of nodes) {
    if (e.op === "const" || e.op === "pub") isBase.set(e, true);
    else if (e.op === "trace" || e.op === "fixed") isBase.set(e, false);
    else isBase.set(e, kids(e).every((k) => isBase.get(k)));
  }

  // liveness → memory slots
  const roots = constraints.map(C);
  const rootSet = new Set(roots);
  const lastUse = new Map<Expr, number>();
  nodes.forEach((e, i) => {
    for (const k of kids(e)) lastUse.set(k, i);
  });
  const needsSlot = (e: Expr): boolean => e.op !== "const" && e.op !== "pub";
  const slotOf = new Map<Expr, number>();
  const free: number[] = [];
  let nSlots = 0;
  const BASE = 0x80;
  const val = (e: Expr): string => {
    if (e.op === "const") return String(e.v);
    if (e.op === "pub") return `shr(224, calldataload(${offPub + 4 * e.idx}))`;
    return `mload(${BASE + 32 * slotOf.get(e)!})`;
  };
  const lines: string[] = [];
  const powNeeded = new Map<string, { e: number; m: (x: string, y: string) => string }>();
  nodes.forEach((e, i) => {
    if (!needsSlot(e)) return;
    let src: string;
    const [a, b] = kids(e);
    switch (e.op) {
      case "trace":
        src = `ld4(${offOod + 16 * (e.next ? nT + e.col : e.col)})`;
        break;
      case "fixed":
        src = `ld4(${offOod + 16 * (2 * nT + e.col)})`;
        break;
      case "add": {
        const [ba, bb] = [isBase.get(a)!, isBase.get(b)!];
        src = ba && bb ? `addmod(${val(a)}, ${val(b)}, ${P})` : ba ? `addb(${val(b)}, ${val(a)})` : bb ? `addb(${val(a)}, ${val(b)})` : `add4(${val(a)}, ${val(b)})`;
        break;
      }
      case "sub": {
        const [ba, bb] = [isBase.get(a)!, isBase.get(b)!];
        src =
          ba && bb
            ? `addmod(${val(a)}, sub(${P}, ${val(b)}), ${P})`
            : bb
              ? `addb(${val(a)}, sub(${P}, ${val(b)}))`
              : `sub4(${val(a)}, ${val(b)})`; // base − ext: a base value is a valid packed Fp4 as is
        break;
      }
      case "mul": {
        const [ba, bb] = [isBase.get(a)!, isBase.get(b)!];
        src = ba && bb ? `mulmod(${val(a)}, ${val(b)}, ${P})` : ba ? `scale4(${val(a)}, ${val(b)})` : bb ? `scale4(${val(b)}, ${val(a)})` : `mul4(${val(a)}, ${val(b)})`;
        break;
      }
      case "neg":
        src = isBase.get(a) ? `mod(sub(${P}, ${val(a)}), ${P})` : `sub4(0, ${val(a)})`;
        break;
      case "pow": {
        const m = isBase.get(a) ? (x: string, y: string) => `mulmod(${x}, ${y}, ${P})` : (x: string, y: string) => `mul4(${x}, ${y})`;
        src = `pow_${isBase.get(a) ? "b" : "e"}${e.e}(${val(a)})`;
        powNeeded.set(`${isBase.get(a) ? "b" : "e"}${e.e}`, { e: e.e, m });
        break;
      }
      default:
        throw new Error("unreachable");
    }
    // free children whose last use is this node (before allocating, so the slot can be reused in place)
    for (const k of new Set(kids(e))) if (lastUse.get(k) === i && slotOf.has(k) && !rootSet.has(k)) free.push(slotOf.get(k)!);
    const slot = free.length ? free.pop()! : nSlots++;
    slotOf.set(e, slot);
    lines.push(`mstore(${BASE + 32 * slot}, ${src})`);
  });
  // Σ α^i C_i by Horner from the last constraint
  const alpha = "calldataload(0)";
  const lift = (e: Expr): string => val(e); // base values are valid packed Fp4
  lines.push(`let acc := ${lift(roots[roots.length - 1])}`);
  lines.push(`let al := ${alpha}`);
  for (let i = roots.length - 2; i >= 0; i--) {
    const r = roots[i];
    lines.push(isBase.get(r) ? `acc := addb(mul4(acc, al), ${val(r)})` : `acc := add4(mul4(acc, al), ${val(r)})`);
  }
  lines.push(`mstore(0, acc)`, `return(0, 32)`);

  const powFns = [...powNeeded.entries()]
    .map(([name, { e, m }]) => {
      // square-and-multiply, unrolled
      const body: string[] = [];
      let first = true;
      let base = "x";
      let n = e;
      let k = 0;
      while (n > 0) {
        if (n & 1) {
          if (first) {
            body.push(`r := ${base}`);
            first = false;
          } else body.push(`r := ${m("r", base)}`);
        }
        n >>= 1;
        if (n > 0) {
          body.push(`let s${k} := ${m(base, base)}`);
          base = `s${k++}`;
        }
      }
      return `      function pow_${name}(x) -> r {\n        ${body.join("\n        ")}\n      }`;
    })
    .join("\n");

  const source = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ${contractName}
/// @notice GENERATED by shield/scripts/gen-solidity.ts from the AIR "${air.id}". Do not edit.
/// @dev Evaluates constraints ${start}..${end - 1} of ${air.constraints.length} at the out-of-domain point z and returns
///      Σ_i α^i·C_{${start}+i}(z).
///      Calldata: alpha (32) | ${air.numPublic} publics (4 bytes each) | OOD block (${callLen - offOod} bytes).
///      Canonical ranges are checked by the verifier before the call. ${nodes.length} DAG nodes, ${nSlots} slots.
contract ${contractName} {
    fallback() external {
        assembly {
${yulFieldHelpers()}
      function addb(a, b) -> r {
        // a packed Fp4 plus a base element
        r := or(and(a, not(${M64})), addmod(and(a, ${M64}), b, ${P}))
      }
      function ld4(off) -> r {
        let w := calldataload(off)
        r := pk(shr(224, w), and(shr(192, w), 0xffffffff), and(shr(160, w), 0xffffffff), and(shr(128, w), 0xffffffff))
      }
${powFns}
      if iszero(eq(calldatasize(), ${callLen})) { revert(0, 0) }
      ${lines.join("\n      ")}
        }
    }
}
`;
  return { source, statements: lines.length };
}

// ---------------------------------------------------------------------------------------------------------
// Verifier

export interface VerifierConstants {
  proofLen: number;
  circuitSeed: string;
  fixedRoot: string;
}

export function errorSelector(): string {
  return toHex(keccak(new TextEncoder().encode("VerifyFailed(uint256)")).slice(0, 4));
}

/** With `debugGas`, the verifier logs gas() at checkpoints (log1 topic = checkpoint id) and is not `view`. */
/**
 * The verifier takes its evaluators as constructor arguments and pins each by the keccak256 of its runtime code
 * (`codeHashes`, known once the evaluators are compiled). Deploying them separately keeps every contract under the
 * EIP-3860 initcode limit; the pin keeps the guarantee that a verifier only ever runs this circuit's evaluators.
 */
export function emitVerifier(s: Setup, contractName: string, evals: AirEvalChunk[], opts: { debugGas?: boolean; codeHashes?: string[] } = {}): string {
  const hashes = opts.codeHashes ?? evals.map(() => "0x" + "00".repeat(32));
  if (hashes.length !== evals.length) throw new Error("one code hash per evaluator");
  const cp = (id: number): string => (opts.debugGas ? `log2(0, 0, ${id}, gas()) ` : "");
  const { air, params, layout: lay } = s;
  const shape = proofShape(air, params, lay);
  const nT = air.numTrace;
  const nF = air.numFixed;
  const K = lay.K;
  const NPUB = air.numPublic;
  const Q = params.numQueries;
  const NG = 2 * nT + nF + K;
  const logL = lay.logL;
  const OOD_LEN = oodBytes(shape);
  const OFF_OOD = 64;
  const OFF_FRI_ROOTS = OFF_OOD + OOD_LEN;
  const NL = lay.friLogSizes.length;
  const OFF_FINAL = OFF_FRI_ROOTS + 32 * NL;
  const F = lay.finalCoeffs;
  const OFF_NONCE = OFF_FINAL + 16 * F;
  const OFF_QUERIES = OFF_NONCE + 8;
  const QLEN = queryBytes(shape);
  const HEAD_LEN = headBytes(shape);
  const MAX_LEN = maxProofBytes(shape);
  if (OFF_QUERIES + Q * QLEN !== HEAD_LEN) throw new Error("layout mismatch");
  const Q_FIXED = 4 * nT;
  const Q_COMP = Q_FIXED + 4 * nF;
  const Q_FRI = Q_COMP + 16 * K;
  if (params.grindingBits <= 0 || params.grindingBits > 32) throw new Error("grinding bits out of the supported range");

  // memory map (absolute addresses)
  const V_ALPHA = 0x80;
  const V_Z = 0xa0;
  const V_ZW = 0xc0;
  const V_GAMMA = 0xe0;
  const V_CZ = 0x100;
  const V_CZW = 0x120;
  const T_BETAS = 0x140;
  const T_POS = T_BETAS + 32 * NL;
  const T_DEN = T_POS + 32 * Q;
  const T_PRE = T_DEN + 64 * Q;
  const T_GP = T_PRE + 64 * Q;
  const AIRIN = T_GP + 32 * NG;
  const AIRIN_LEN = 32 + 4 * NPUB + OOD_LEN;
  const BUF = AIRIN + AIRIN_LEN + 32;
  const BUF_LEN = 32 + Math.max(OOD_LEN, 4 * NPUB, 16 * F, 4 * nT, 4 * nF, 16 * K, 128);
  // opened leaves, (index, hash) per query, one table per tree: trace, fixed, composition, FRI layers
  const T_OPEN = BUF + BUF_LEN + 64;
  const openAt = (tree: number) => T_OPEN + 64 * Q * tree;
  const MEM_END = openAt(3 + NL);

  const ST0 = toHex(keccak(s.circuitSeed));
  const omegaN = rootOfUnity(air.logN);
  const wL = rootOfUnity(logL);
  const zeta = rootOfUnity(3);
  const zi = (j: number) => inv(pow(zeta, j));
  const INV8 = inv(8);

  // FRI layer blocks, unrolled
  let shift = GENERATOR;
  let friOff = Q_FRI;
  const layers: string[] = [];
  lay.friLogSizes.forEach((ls, l) => {
    const shiftInv = inv(shift);
    const wInv = inv(rootOfUnity(ls));
    const h = ls - 3;
    layers.push(`
        {
          // FRI layer ${l}: domain 2^${ls}, leaves of 8 at 2^${h} positions
          let lo := add(qb, ${friOff})
          let t := and(qcur, ${(1 << h) - 1})
          if iszero(eq(ld4(add(lo, shl(4, shr(${h}, qcur)))), val)) { fail(10) }
          calldatacopy(${BUF}, lo, 128)
          opened(${openAt(3 + l)}, qi, t, keccak256(${BUF}, 128))
          val := fold8(lo, mulmod(${shiftInv}, bpow(${wInv}, t), ${P}), mload(${T_BETAS + 32 * l}))
          qcur := t
        }`);
    friOff += 128;
    shift = pow(shift, 8);
  });
  const finalLog = (lay.friLogSizes.at(-1) ?? logL + 3) - 3;
  const wF = rootOfUnity(finalLog);

  const body = `
${yulFieldHelpers()}
      function fail(code) {
        mstore(0, shl(224, ${errorSelector()}))
        mstore(4, code)
        revert(0, 36)
      }
      // a 16-byte Fp4 from calldata, rejecting non-canonical coefficients
      function ld4(off) -> r {
        let w := calldataload(off)
        let c0 := shr(224, w)
        let c1 := and(shr(192, w), 0xffffffff)
        let c2 := and(shr(160, w), 0xffffffff)
        let c3 := and(shr(128, w), 0xffffffff)
        if iszero(and(and(lt(c0, ${P}), lt(c1, ${P})), and(lt(c2, ${P}), lt(c3, ${P})))) { fail(3) }
        r := pk(c0, c1, c2, c3)
      }
      function bpow(b, e) -> r {
        r := 1
        for {} e {} {
          if and(e, 1) { r := mulmod(r, b, ${P}) }
          b := mulmod(b, b, ${P})
          e := shr(1, e)
        }
      }
      function pow4(a, e) -> r {
        r := 1
        for {} e {} {
          if and(e, 1) { r := mul4(r, a) }
          a := mul4(a, a)
          e := shr(1, e)
        }
      }
      // inverse through the norm to Fp[y]/(y² − ${W}), y = x²: a⁻¹ = a(−x)·(c0 − c1·y)/(c0² − ${W}·c1²)
      function inv4(a) -> r {
        let a0 := and(a, ${M64})
        let a1 := and(shr(64, a), ${M64})
        let a2 := and(shr(128, a), ${M64})
        let a3 := shr(192, a)
        let c0 := addmod(addmod(mulmod(a0, a0, ${P}), mulmod(${W}, mulmod(a2, a2, ${P}), ${P}), ${P}), sub(${P}, mulmod(${2 * W}, mulmod(a1, a3, ${P}), ${P})), ${P})
        let c1 := addmod(mulmod(2, mulmod(a0, a2, ${P}), ${P}), sub(${P}, addmod(mulmod(a1, a1, ${P}), mulmod(${W}, mulmod(a3, a3, ${P}), ${P}), ${P})), ${P})
        let d := addmod(mulmod(c0, c0, ${P}), sub(${P}, mulmod(${W}, mulmod(c1, c1, ${P}), ${P})), ${P})
        if iszero(d) { fail(16) }
        d := bpow(d, ${P - 2})
        c0 := mulmod(c0, d, ${P}) // e0 = c0/d
        c1 := mulmod(sub(${P}, c1), d, ${P}) // e2 = −c1/d
        // (a0 − a1·x + a2·x² − a3·x³)(e0 + e2·x²)
        r := addmod(mulmod(a0, c0, ${P}), mulmod(${W}, mulmod(a2, c1, ${P}), ${P}), ${P})
        r := or(r, shl(64, mod(sub(${P}, addmod(mulmod(a1, c0, ${P}), mulmod(${W}, mulmod(a3, c1, ${P}), ${P}), ${P})), ${P})))
        r := or(r, shl(128, addmod(mulmod(a0, c1, ${P}), mulmod(a2, c0, ${P}), ${P})))
        r := or(r, shl(192, mod(sub(${P}, addmod(mulmod(a1, c1, ${P}), mulmod(a3, c0, ${P}), ${P})), ${P})))
      }
      function sq(st) -> r {
        mstore(0, st)
        r := keccak256(0, 32)
      }
      function absorb32(st, w) -> r {
        mstore(0, st)
        mstore(32, w)
        r := keccak256(0, 64)
      }
      // four big-endian 64-bit words of the state, each reduced mod p
      function fp4of(st) -> r {
        r := pk(mod(shr(192, st), ${P}), mod(and(shr(128, st), ${M64}), ${P}), mod(and(shr(64, st), ${M64}), ${P}), mod(and(st, ${M64}), ${P}))
      }
      function opened(table, qi, idx, h) {
        let a := add(table, shl(6, qi))
        mstore(a, idx)
        mstore(add(a, 32), h)
      }
      // Merkle multiproof (shield/src/hash.ts multiVerify): the ${Q} opened leaves of one tree, in \`table\`, against
      // \`root\`. Sorts by index, merges repeats (equal hashes required), then climbs, pairing known siblings and
      // reading the others from calldata at sp. Returns the stream position after the last sibling used, or 0 if the
      // opening is invalid (a calldata position is never 0 here).
      function mverify(table, depth, root, sp, end) -> r {
        for { let i := 1 } lt(i, ${Q}) { i := add(i, 1) } {
          let a := add(table, shl(6, i))
          let ki := mload(a)
          let hi := mload(add(a, 32))
          let j := i
          for {} j {} {
            let b := add(table, shl(6, sub(j, 1)))
            let kb := mload(b)
            if iszero(gt(kb, ki)) { break }
            mstore(add(b, 64), kb)
            mstore(add(b, 96), mload(add(b, 32)))
            j := sub(j, 1)
          }
          let c := add(table, shl(6, j))
          mstore(c, ki)
          mstore(add(c, 32), hi)
        }
        let n := 1
        for { let i := 1 } lt(i, ${Q}) { i := add(i, 1) } {
          let a := add(table, shl(6, i))
          let last := add(table, shl(6, sub(n, 1)))
          switch eq(mload(a), mload(last))
          case 1 { if iszero(eq(mload(add(a, 32)), mload(add(last, 32)))) { leave } }
          default {
            let w := add(table, shl(6, n))
            mstore(w, mload(a))
            mstore(add(w, 32), mload(add(a, 32)))
            n := add(n, 1)
          }
        }
        for { let l := 0 } lt(l, depth) { l := add(l, 1) } {
          let w := 0
          for { let i := 0 } lt(i, n) { i := add(i, 1) } {
            let a := add(table, shl(6, i))
            let idx := mload(a)
            let h := mload(add(a, 32))
            let paired := 0
            if iszero(and(idx, 1)) {
              if lt(add(i, 1), n) { paired := eq(mload(add(a, 64)), add(idx, 1)) }
            }
            switch paired
            case 1 {
              mstore(0, h)
              mstore(32, mload(add(a, 96)))
              i := add(i, 1)
            }
            default {
              if iszero(lt(sp, end)) { leave }
              let sib := calldataload(sp)
              sp := add(sp, 32)
              switch and(idx, 1)
              case 0 {
                mstore(0, h)
                mstore(32, sib)
              }
              default {
                mstore(0, sib)
                mstore(32, h)
              }
            }
            let o := add(table, shl(6, w))
            mstore(o, shr(1, idx))
            mstore(add(o, 32), keccak256(0, 64))
            w := add(w, 1)
          }
          n := w
        }
        if eq(mload(add(table, 32)), root) { r := sp }
      }
      // Σ_i row[i]·gp[i] for n base values at calldata off (4 bytes each), gp packed Fp4 words at memory g
      function rowDot(off, n, g) -> r {
        let a0 := 0
        let a1 := 0
        let a2 := 0
        let a3 := 0
        for { let i := 0 } lt(i, n) { i := add(i, 1) } {
          let v := shr(224, calldataload(add(off, shl(2, i))))
          if iszero(lt(v, ${P})) { fail(9) }
          let w := mload(add(g, shl(5, i)))
          a0 := add(a0, mul(v, and(w, ${M64})))
          a1 := add(a1, mul(v, and(shr(64, w), ${M64})))
          a2 := add(a2, mul(v, and(shr(128, w), ${M64})))
          a3 := add(a3, mul(v, shr(192, w)))
        }
        r := pk(mod(a0, ${P}), mod(a1, ${P}), mod(a2, ${P}), mod(a3, ${P}))
      }
      // one radix-2 fold, unnormalized: (a + b) + β·(a − b)·s, with s = 1/y for the pair (f(y), f(−y))
      function f2(a, b, s, beta) -> r {
        r := add4(add4(a, b), mul4(beta, scale4(s, sub4(a, b))))
      }
      // fold the 8 values at x·ζ^j (j = 0..7) with β: three radix-2 folds with β, β², β⁴, then ÷ 8
      function fold8(lo, xinv, beta) -> r {
        r := fold4(
          f2(ld4(lo), ld4(add(lo, 64)), xinv, beta),
          f2(ld4(add(lo, 16)), ld4(add(lo, 80)), mulmod(xinv, ${zi(1)}, ${P}), beta),
          f2(ld4(add(lo, 32)), ld4(add(lo, 96)), mulmod(xinv, ${zi(2)}, ${P}), beta),
          f2(ld4(add(lo, 48)), ld4(add(lo, 112)), mulmod(xinv, ${zi(3)}, ${P}), beta),
          mulmod(xinv, xinv, ${P}),
          mul4(beta, beta)
        )
      }
      // the 4 values at x²·ζ^(2j), then the 2 at x⁴·ζ^(4j); x2 = 1/x², b2 = β²
      function fold4(g0, g1, g2, g3, x2, b2) -> r {
        r := scale4(${INV8}, f2(f2(g0, g2, x2, b2), f2(g1, g3, mulmod(x2, ${zi(2)}, ${P}), b2), mulmod(x2, x2, ${P}), mul4(b2, b2)))
      }
      function checkQuery(p, qi) {
        let q := mload(add(${T_POS}, shl(5, qi)))
        let qb := add(add(p, ${OFF_QUERIES}), mul(qi, ${QLEN}))
        // trace, fixed and composition leaves, checked against their commitments after the loop
        calldatacopy(${BUF}, qb, ${4 * nT})
        opened(${openAt(0)}, qi, q, keccak256(${BUF}, ${4 * nT}))
        calldatacopy(${BUF}, add(qb, ${Q_FIXED}), ${4 * nF})
        opened(${openAt(1)}, qi, q, keccak256(${BUF}, ${4 * nF}))
        calldatacopy(${BUF}, add(qb, ${Q_COMP}), ${16 * K})
        opened(${openAt(2)}, qi, q, keccak256(${BUF}, ${16 * K}))
        ${cp(10)}
        // DEEP quotient at x_q
        let A := add4(rowDot(qb, ${nT}, ${T_GP}), rowDot(add(qb, ${Q_FIXED}), ${nF}, ${T_GP + 32 * 2 * nT}))
        for { let k := 0 } lt(k, ${K}) { k := add(k, 1) } {
          A := add4(A, mul4(mload(add(${T_GP + 32 * (2 * nT + nF)}, shl(5, k))), ld4(add(add(qb, ${Q_COMP}), shl(4, k)))))
        }
        let B := rowDot(qb, ${nT}, ${T_GP + 32 * nT})
        let val := add4(
          mul4(sub4(A, mload(${V_CZ})), mload(add(${T_DEN}, shl(6, qi)))),
          mul4(sub4(B, mload(${V_CZW})), mload(add(${T_DEN + 32}, shl(6, qi))))
        )
        let qcur := q
        ${cp(11)}
${layers.join("\n")}
        ${cp(12)}
        // final polynomial (degree < ${F}) at the folded point
        let xf := mulmod(${shift}, bpow(${wF}, qcur), ${P})
        let pf := ld4(add(p, ${OFF_FINAL + 16 * (F - 1)}))
        for { let i := ${F - 1} } i {} {
          i := sub(i, 1)
          pf := add4(scale4(xf, pf), ld4(add(p, add(${OFF_FINAL}, shl(4, i)))))
        }
        if iszero(eq(pf, val)) { fail(12) }
      }

      let p := proof.offset
      // 1. transcript: circuit seed, publics, extra data, trace commitment → α
      mstore(${BUF}, ${ST0})
      for { let i := 0 } lt(i, ${NPUB}) { i := add(i, 1) } {
        let v := calldataload(add(publics.offset, shl(5, i)))
        if iszero(lt(v, ${P})) { fail(2) }
        mstore(add(${BUF + 32}, shl(2, i)), shl(224, v))
        mstore(add(${AIRIN + 32}, shl(2, i)), shl(224, v))
      }
      let st := keccak256(${BUF}, ${32 + 4 * NPUB})
      st := absorb32(st, extra)
      st := absorb32(st, calldataload(p))
      st := sq(st)
      mstore(${V_ALPHA}, fp4of(st))
      // composition commitment → z ∉ Fp
      st := absorb32(st, calldataload(add(p, 32)))
      for {} 1 {} {
        st := sq(st)
        let z := fp4of(st)
        if shr(64, z) {
          mstore(${V_Z}, z)
          break
        }
      }
      // OOD values: canonical, absorbed → γ
      for { let i := 0 } lt(i, ${NG}) { i := add(i, 1) } { pop(ld4(add(p, add(${OFF_OOD}, shl(4, i))))) }
      mstore(${BUF}, st)
      calldatacopy(${BUF + 32}, add(p, ${OFF_OOD}), ${OOD_LEN})
      st := keccak256(${BUF}, ${32 + OOD_LEN})
      st := sq(st)
      mstore(${V_GAMMA}, fp4of(st))

      ${cp(1)}
      // 2. constraints at z (generated evaluator) against the composition chunks: C(z) = H(z)·(z^N − 1)
      mstore(${AIRIN}, mload(${V_ALPHA}))
      calldatacopy(${AIRIN + 32 + 4 * NPUB}, add(p, ${OFF_OOD}), ${OOD_LEN})
      {
        // Σ_c α^start_c · R_c, Horner over the evaluator chunks from the last
        let cz := 0
${[...evals]
  .reverse()
  .map(
    (e, i, arr) => `        if iszero(staticcall(gas(), air${evals.indexOf(e)}, ${AIRIN}, ${AIRIN_LEN}, 0, 32)) { fail(13) }
        if iszero(eq(returndatasize(), 32)) { fail(13) }
        cz := add4(${i === 0 ? "0" : `mul4(cz, pow4(mload(${V_ALPHA}), ${arr[i - 1].start - e.start}))`}, mload(0))`,
  )
  .join("\n")}
        let zN := mload(${V_Z})
        for { let i := 0 } lt(i, ${air.logN}) { i := add(i, 1) } { zN := mul4(zN, zN) }
        let hz := ld4(add(p, ${OFF_OOD + 16 * (NG - 1)}))
        for { let k := ${K - 1} } k {} {
          k := sub(k, 1)
          hz := add4(mul4(hz, zN), ld4(add(p, add(${OFF_OOD + 16 * (2 * nT + nF)}, shl(4, k)))))
        }
        if iszero(eq(cz, mul4(hz, sub4(zN, 1)))) { fail(4) }
      }

      ${cp(2)}
      // 3. FRI commitments → β_l; final polynomial; grinding; query positions
      for { let l := 0 } lt(l, ${NL}) { l := add(l, 1) } {
        st := absorb32(st, calldataload(add(p, add(${OFF_FRI_ROOTS}, shl(5, l)))))
        st := sq(st)
        mstore(add(${T_BETAS}, shl(5, l)), fp4of(st))
      }
      for { let i := 0 } lt(i, ${F}) { i := add(i, 1) } { pop(ld4(add(p, add(${OFF_FINAL}, shl(4, i))))) }
      mstore(${BUF}, st)
      calldatacopy(${BUF + 32}, add(p, ${OFF_FINAL}), ${16 * F})
      st := keccak256(${BUF}, ${32 + 16 * F})
      mstore(0, st)
      calldatacopy(32, add(p, ${OFF_NONCE}), 8)
      st := keccak256(0, 40)
      if shr(${256 - params.grindingBits}, st) { fail(5) }
      for { let i := 0 } lt(i, ${Q}) { i := add(i, 1) } {
        if iszero(and(i, 7)) { st := sq(st) }
        mstore(add(${T_POS}, shl(5, i)), and(shr(sub(224, shl(5, and(i, 7))), st), ${(2 ** logL - 1) >>> 0}))
      }

      ${cp(3)}
      // 4. DEEP: powers of γ, the constant parts at z and z·ω
      {
        let gm := mload(${V_GAMMA})
        let g := 1
        for { let i := 0 } lt(i, ${NG}) { i := add(i, 1) } {
          mstore(add(${T_GP}, shl(5, i)), g)
          g := mul4(g, gm)
        }
        let cz := 0
        for { let j := 0 } lt(j, ${nT}) { j := add(j, 1) } {
          cz := add4(cz, mul4(mload(add(${T_GP}, shl(5, j))), ld4(add(p, add(${OFF_OOD}, shl(4, j))))))
        }
        for { let j := 0 } lt(j, ${nF + K}) { j := add(j, 1) } {
          cz := add4(cz, mul4(mload(add(${T_GP + 32 * 2 * nT}, shl(5, j))), ld4(add(p, add(${OFF_OOD + 16 * 2 * nT}, shl(4, j))))))
        }
        mstore(${V_CZ}, cz)
        let czw := 0
        for { let j := 0 } lt(j, ${nT}) { j := add(j, 1) } {
          czw := add4(czw, mul4(mload(add(${T_GP + 32 * nT}, shl(5, j))), ld4(add(p, add(${OFF_OOD + 16 * nT}, shl(4, j))))))
        }
        mstore(${V_CZW}, czw)
      }
      ${cp(4)}
      // denominators x_q − z and x_q − z·ω for every query, inverted together
      {
        let z := mload(${V_Z})
        let zw := scale4(${omegaN}, z)
        for { let i := 0 } lt(i, ${Q}) { i := add(i, 1) } {
          let x := mulmod(${GENERATOR}, bpow(${wL}, mload(add(${T_POS}, shl(5, i)))), ${P})
          mstore(add(${T_DEN}, shl(6, i)), sub4(x, z))
          mstore(add(${T_DEN + 32}, shl(6, i)), sub4(x, zw))
        }
        let acc := 1
        for { let i := 0 } lt(i, ${2 * Q}) { i := add(i, 1) } {
          mstore(add(${T_PRE}, shl(5, i)), acc)
          acc := mul4(acc, mload(add(${T_DEN}, shl(5, i))))
        }
        let iv := inv4(acc)
        for { let i := ${2 * Q} } i {} {
          i := sub(i, 1)
          let d := mload(add(${T_DEN}, shl(5, i)))
          mstore(add(${T_DEN}, shl(5, i)), mul4(iv, mload(add(${T_PRE}, shl(5, i)))))
          iv := mul4(iv, d)
        }
      }

      ${cp(5)}
      // 5. queries
      for { let qi := 0 } lt(qi, ${Q}) { qi := add(qi, 1) } { checkQuery(p, qi) }
      ${cp(6)}
      // 6. every opening against its commitment; the sibling stream must be used up exactly
      {
        let end := add(p, proof.length)
        let sp := add(p, ${HEAD_LEN})
        sp := mverify(${openAt(0)}, ${logL}, calldataload(p), sp, end)
        if iszero(sp) { fail(6) }
        sp := mverify(${openAt(1)}, ${logL}, ${toHex(s.fixedRoot)}, sp, end)
        if iszero(sp) { fail(7) }
        sp := mverify(${openAt(2)}, ${logL}, calldataload(add(p, 32)), sp, end)
        if iszero(sp) { fail(8) }
${lay.friLogSizes.map((ls, l) => `        sp := mverify(${openAt(3 + l)}, ${ls - 3}, calldataload(add(p, ${OFF_FRI_ROOTS + 32 * l})), sp, end)\n        if iszero(sp) { fail(11) }`).join("\n")}
        if iszero(eq(sp, end)) { fail(14) }
      }
      ${cp(7)}
      mstore(0x40, ${MEM_END})`;

  return `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ${contractName}
/// @notice GENERATED by shield/scripts/gen-solidity.ts. Do not edit.
/// @notice Verifies a post-quantum STARK (DEEP-ALI + FRI over BabyBear⁴, keccak256 commitments, no trusted setup)
///         for the AIR "${air.id}".
/// @dev Parameters: blowup ${lay.blowup}, ${Q} queries, ${params.grindingBits} grinding bits, FRI folding by 8
///      → ~${Q * params.logBlowup + params.grindingBits} bits of conjectured security. Trace 2^${air.logN} × ${nT}, ${nF} fixed columns,
///      ${air.constraints.length} constraints of degree ≤ ${lay.maxDegree}. Proof: ${HEAD_LEN} bytes plus a Merkle multiproof stream
///      (at most ${MAX_LEN} in all), layout in shield/src/stark/serialize.ts.
contract ${contractName} {
    /// @notice The proof failed check \`code\` (see shield/src/solidity/codegen.ts for the list).
    error VerifyFailed(uint256 code);

    /// @notice Every proof is HEAD_LENGTH bytes plus whole 32-byte Merkle siblings, at most MAX_PROOF_LENGTH in all.
    uint256 public constant HEAD_LENGTH = ${HEAD_LEN};
    uint256 public constant MAX_PROOF_LENGTH = ${MAX_LEN};
    uint256 public constant NUM_PUBLIC = ${NPUB};
    bytes32 public constant CIRCUIT_SEED = ${toHex(s.circuitSeed)};
    bytes32 public constant FIXED_ROOT = ${toHex(s.fixedRoot)};

    /// @notice The constraint evaluators (the constraints are split to respect the code size limit). Each is
    ///         deployed on its own, to keep every deployment under the EIP-3860 initcode limit, and pinned here by
    ///         the hash of its runtime code, so this verifier only ever runs the evaluators made for this circuit.
${evals.map((e, i) => `    address public immutable AIR${i}; // ${e.name}: constraints ${e.start}..${e.end - 1}`).join("\n")}
${evals.map((_, i) => `    bytes32 public constant AIR${i}_CODEHASH = ${hashes[i]};`).join("\n")}

    /// @notice Evaluator \`index\` is not the code generated for this circuit.
    error WrongEvaluator(uint256 index);

    constructor(address[${evals.length}] memory airs) {
${evals.map((_, i) => `        if (airs[${i}].codehash != AIR${i}_CODEHASH) revert WrongEvaluator(${i});\n        AIR${i} = airs[${i}];`).join("\n")}
    }

    /// @notice Reverts with VerifyFailed(code) unless \`proof\` proves the statement (\`publics\`, \`extra\`).
    /// @param proof   the serialized proof: HEAD_LENGTH bytes, then the sibling stream
    /// @param publics the public inputs, each < 2013265921
    /// @param extra   32 bytes bound into the transcript (e.g. a hash of recipient, relayer and fee)
    function verify(bytes calldata proof, uint256[] calldata publics, bytes32 extra) external ${opts.debugGas ? "" : "view "}returns (bool) {
        if (proof.length < HEAD_LENGTH || proof.length > MAX_PROOF_LENGTH || (proof.length - HEAD_LENGTH) % 32 != 0) {
            revert VerifyFailed(1);
        }
        if (publics.length != NUM_PUBLIC) revert VerifyFailed(1);
${evals.map((_, i) => `        address air${i} = AIR${i};`).join("\n")}
        assembly {${body}
        }
        return true;
    }
}
`;
}

/** Error codes of the generated verifier. */
export const VERIFY_ERRORS: Record<number, string> = {
  1: "proof or public input length",
  2: "public input out of range",
  3: "non-canonical field element in the proof",
  4: "composition polynomial does not match the constraints at z",
  5: "grinding",
  6: "trace Merkle path",
  7: "fixed Merkle path",
  8: "composition Merkle path",
  9: "trace/fixed opening out of range",
  10: "FRI layer value mismatch",
  11: "FRI Merkle path",
  12: "FRI final polynomial mismatch",
  13: "AIR evaluator call failed",
  14: "unused Merkle siblings",
  16: "zero denominator",
};
