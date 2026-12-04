import {
  P,
  GENERATOR,
  mul,
  add,
  sub,
  pow,
  inv,
  rootOfUnity,
  add4,
  sub4,
  mul4,
  scale4,
  pow4,
  eq4,
  batchInv4,
  ONE4,
  ZERO4,
  type Fp4,
} from "../field.js";
import { intt, cosetEvaluate, cosetInterpolate } from "../ntt.js";
import {
  Transcript,
  MerkleTree,
  keccak,
  concat,
  encodeU32s,
  encodeFp4s,
  multiOpen,
  multiVerify,
  type Bytes,
} from "../hash.js";
import { compileBase, degree, evalFp4 } from "./expr.js";
import { DEFAULT_PARAMS, type Air, type StarkParams } from "./air.js";

/**
 * A univariate STARK with DEEP-ALI and FRI, everything hash-based (keccak256) and therefore plausibly
 * post-quantum: there is no elliptic curve, pairing or trusted setup anywhere.
 *
 * Protocol (Fiat–Shamir, transcript in hash.ts):
 *  1. commit the trace LDE (rows, coset g·⟨ω_L⟩, L = N·blowup)                         → α
 *  2. commit the composition H = Σ α^i·C_i / (x^N − 1), split into K chunks of degree < N  → z ∈ Fp4 \ Fp
 *  3. send trace(z), trace(z·ω_N), fixed(z), H_k(z)                                         → γ
 *  4. FRI on the DEEP quotient g(x) = Σ γ^i (v_i(x) − v_i(z))/(x − z) + Σ γ^j (T_j(x) − T_j(zω))/(x − zω)
 *     layers folded by 8, each committed in leaves of 8 sibling values                     → β_i
 *  5. final polynomial in clear, grinding nonce, then `numQueries` query positions.
 */

export const DOMAIN_TAG = "QV-SHIELD-STARK/v1";
const FOLD = 8; // must equal 2^friLogArity; kept as a constant for readability of the fold code

export interface Layout {
  N: number;
  logN: number;
  logL: number;
  L: number;
  blowup: number;
  K: number; // composition chunks
  maxDegree: number;
  /** log2 sizes of the committed FRI layer domains (layer 0 = the DEEP quotient on the LDE domain). */
  friLogSizes: number[];
  /** Number of coefficients of the final polynomial. */
  finalCoeffs: number;
}

export function layout(air: Air, params: StarkParams = DEFAULT_PARAMS): Layout {
  if (params.friLogArity !== 3) throw new Error("this implementation folds by 8 (friLogArity = 3)");
  const N = 1 << air.logN;
  const memo = new Map();
  const maxDegree = Math.max(1, ...air.constraints.map((e) => degree(e, memo)));
  const K = Math.max(1, maxDegree - 1);
  const logL = air.logN + params.logBlowup;
  if ((1 << params.logBlowup) < K) throw new Error(`blowup ${1 << params.logBlowup} too small for degree ${maxDegree}`);
  const friLogSizes: number[] = [];
  let deg = N;
  let logSize = logL;
  while (deg > params.friFinalDegree) {
    friLogSizes.push(logSize);
    deg /= FOLD;
    logSize -= 3;
  }
  return { N, logN: air.logN, logL, L: 1 << logL, blowup: 1 << params.logBlowup, K, maxDegree, friLogSizes, finalCoeffs: deg };
}

// ---------------------------------------------------------------------------------------------------------
// Proof

export interface QueryOpening {
  traceRow: number[];
  fixedRow: number[];
  compRow: Fp4[];
  fri: { leaf: Fp4[] }[];
}

export interface Proof {
  traceRoot: Bytes;
  compRoot: Bytes;
  traceZ: Fp4[];
  traceZW: Fp4[];
  fixedZ: Fp4[];
  compZ: Fp4[];
  friRoots: Bytes[];
  finalPoly: Fp4[];
  nonce: bigint;
  queries: QueryOpening[];
  /** Merkle siblings for all openings, in order: trace, fixed, composition, then each FRI layer (see multiOpen). */
  siblings: Bytes[];
}

export interface Setup {
  air: Air;
  params: StarkParams;
  layout: Layout;
  fixed: Uint32Array[]; // over the trace domain
  fixedCoeffs: Uint32Array[];
  fixedLde: Uint32Array[];
  fixedTree: MerkleTree;
  fixedRoot: Bytes;
  /** Constant part of the transcript seed: tag, AIR id, dimensions, parameters, fixed root. */
  circuitSeed: Bytes;
}

function rowLeaf(cols: Uint32Array[], q: number, scratch: number[]): Bytes {
  for (let j = 0; j < cols.length; j++) scratch[j] = cols[j][q];
  return keccak(encodeU32s(scratch));
}

export function circuitSeed(air: Air, params: StarkParams, fixedRoot: Bytes): Bytes {
  const tag = new TextEncoder().encode(DOMAIN_TAG);
  const id = keccak(new TextEncoder().encode(air.id));
  const dims = encodeU32s([
    air.logN,
    air.numTrace,
    air.numFixed,
    air.numPublic,
    air.constraints.length,
    params.logBlowup,
    params.numQueries,
    params.grindingBits,
    params.friLogArity,
    params.friFinalDegree,
  ]);
  return keccak(concat(tag, id, dims, fixedRoot));
}

export function setup(air: Air, params: StarkParams = DEFAULT_PARAMS): Setup {
  const lay = layout(air, params);
  const fixed = air.fixedColumns();
  if (fixed.length !== air.numFixed) throw new Error("fixed column count mismatch");
  const fixedCoeffs = fixed.map((col) => {
    if (col.length !== lay.N) throw new Error("fixed column length mismatch");
    return intt(Uint32Array.from(col));
  });
  const fixedLde = fixedCoeffs.map((cf) => cosetEvaluate(cf, lay.logL, GENERATOR));
  const scratch = new Array<number>(air.numFixed);
  const leaves: Bytes[] = new Array(lay.L);
  for (let q = 0; q < lay.L; q++) leaves[q] = rowLeaf(fixedLde, q, scratch);
  const fixedTree = new MerkleTree(leaves);
  return {
    air,
    params,
    layout: lay,
    fixed,
    fixedCoeffs,
    fixedLde,
    fixedTree,
    fixedRoot: fixedTree.root,
    circuitSeed: circuitSeed(air, params, fixedTree.root),
  };
}

function startTranscript(seed: Bytes, publics: number[], extra: Bytes): Transcript {
  if (extra.length !== 32) throw new Error("statement extra data must be 32 bytes");
  const tr = new Transcript(seed);
  tr.absorb(encodeU32s(publics));
  tr.absorb(extra);
  return tr;
}

function sampleOod(tr: Transcript): Fp4 {
  for (;;) {
    const z = tr.sampleFp4();
    if (z[1] !== 0 || z[2] !== 0 || z[3] !== 0) return z; // z ∉ Fp ⇒ z^N ≠ 1 and x − z ≠ 0 on the domain
  }
}

/** Horner: base-field coefficients evaluated at an Fp4 point. */
export function evalBaseAt(coeffs: Uint32Array, z: Fp4): Fp4 {
  let r: Fp4 = ZERO4;
  for (let i = coeffs.length - 1; i >= 0; i--) {
    r = mul4(r, z);
    r = [add(r[0], coeffs[i]), r[1], r[2], r[3]];
  }
  return r;
}

/** Horner: Fp4 coefficients (stored as 4 component arrays) at an Fp4 point. */
function evalExtAt(coeffs: Uint32Array[], z: Fp4): Fp4 {
  let r: Fp4 = ZERO4;
  for (let i = coeffs[0].length - 1; i >= 0; i--) {
    r = add4(mul4(r, z), [coeffs[0][i], coeffs[1][i], coeffs[2][i], coeffs[3][i]]);
  }
  return r;
}

function powers4(x: Fp4, n: number): Fp4[] {
  const out: Fp4[] = new Array(n);
  let a: Fp4 = ONE4;
  for (let i = 0; i < n; i++) {
    out[i] = a;
    a = mul4(a, x);
  }
  return out;
}

/** 8th roots of unity ζ^0..ζ^7 and their inverses (the same for every FRI layer). */
const ZETA = (() => {
  const z = rootOfUnity(3);
  const pw: number[] = [];
  let a = 1;
  for (let i = 0; i < 8; i++) {
    pw.push(a);
    a = mul(a, z);
  }
  return { pw, inv: pw.map((x) => (x === 1 ? 1 : inv(x))) };
})();
const INV8 = inv(8);

/**
 * One FRI fold of the 8 values at x·ζ^j (j = 0..7): f_next(x^8) = Σ_m β^m f_m(x^8) where
 * f(X) = Σ_m X^m f_m(X^8), i.e. f_m(x^8) = (1/8)·x^(−m)·Σ_j v_j ζ^(−jm).
 */
export function foldCoset(v: Fp4[], xInv: number, beta: Fp4): Fp4 {
  // r = β / x
  const r = scale4(xInv, beta);
  let acc: Fp4 = ZERO4;
  let rm: Fp4 = ONE4; // (β/x)^m
  for (let m = 0; m < 8; m++) {
    let u: Fp4 = ZERO4;
    for (let j = 0; j < 8; j++) {
      const w = ZETA.inv[(j * m) % 8];
      u = add4(u, w === 1 ? v[j] : scale4(w, v[j]));
    }
    acc = add4(acc, mul4(u, rm));
    rm = mul4(rm, r);
  }
  return scale4(INV8, acc);
}

// ---------------------------------------------------------------------------------------------------------
// Prover

export interface ProveOptions {
  /** 32 bytes bound into the transcript (e.g. the hash of data the proof must not be replayed against). */
  extra?: Bytes;
  /** Check every constraint on the trace before proving and report the first failure. Default true. */
  check?: boolean;
  /** If given, filled with the milliseconds spent in each prover phase. */
  timings?: Record<string, number>;
}

export function checkTrace(air: Air, trace: Uint32Array[], fixed: Uint32Array[], publics: number[]): void {
  const N = 1 << air.logN;
  const ev = compileBase(air.constraints);
  const out = new Uint32Array(air.constraints.length);
  for (let r = 0; r < N; r++) {
    ev(trace, fixed, r, (r + 1) % N, publics, out);
    for (let i = 0; i < out.length; i++)
      if (out[i] !== 0) throw new Error(`constraint ${i} fails on row ${r} (value ${out[i]})`);
  }
}

export function prove(s: Setup, trace: Uint32Array[], publics: number[], opts: ProveOptions = {}): Proof {
  const { air, params, layout: lay } = s;
  const { N, L, logL, blowup, K } = lay;
  if (trace.length !== air.numTrace) throw new Error("trace column count mismatch");
  if (publics.length !== air.numPublic) throw new Error("public input count mismatch");
  if (opts.check !== false) checkTrace(air, trace, s.fixed, publics);
  const extra = opts.extra ?? new Uint8Array(32);
  const tr = startTranscript(s.circuitSeed, publics, extra);

  const tm = opts.timings;
  let tLast = performance.now();
  const lap = (k: string): void => {
    if (!tm) return;
    const now = performance.now();
    tm[k] = (tm[k] ?? 0) + now - tLast;
    tLast = now;
  };
  lap("check");
  // 1. trace LDE + commitment
  const traceCoeffs = trace.map((col) => intt(Uint32Array.from(col)));
  const traceLde = traceCoeffs.map((cf) => cosetEvaluate(cf, logL, GENERATOR));
  const scratchT = new Array<number>(air.numTrace);
  const traceLeaves: Bytes[] = new Array(L);
  for (let q = 0; q < L; q++) traceLeaves[q] = rowLeaf(traceLde, q, scratchT);
  const traceTree = new MerkleTree(traceLeaves);
  tr.absorb(traceTree.root);
  const alpha = tr.sampleFp4();

  lap("trace");
  // 2. composition H = C / Z on the LDE domain
  const nC = air.constraints.length;
  const alphas = powers4(alpha, nC);
  const ev = compileBase(air.constraints);
  const out = new Uint32Array(nC);
  // Z(x_q) = (g·ω_L^q)^N − 1 = g^N·ω_blowup^(q mod blowup) − 1: only `blowup` distinct values.
  const gN = pow(GENERATOR, N);
  const wB = rootOfUnity(params.logBlowup);
  const zInv: number[] = [];
  for (let i = 0, w = 1; i < blowup; i++, w = mul(w, wB)) zInv.push(inv(sub(mul(gN, w), 1)));
  const H = [new Uint32Array(L), new Uint32Array(L), new Uint32Array(L), new Uint32Array(L)];
  for (let q = 0; q < L; q++) {
    ev(traceLde, s.fixedLde, q, (q + blowup) & (L - 1), publics, out);
    let c0 = 0,
      c1 = 0,
      c2 = 0,
      c3 = 0;
    for (let i = 0; i < nC; i++) {
      const e = out[i];
      if (e === 0) continue;
      const a = alphas[i];
      c0 = add(c0, mul(e, a[0]));
      c1 = add(c1, mul(e, a[1]));
      c2 = add(c2, mul(e, a[2]));
      c3 = add(c3, mul(e, a[3]));
    }
    const zi = zInv[q & (blowup - 1)];
    H[0][q] = mul(c0, zi);
    H[1][q] = mul(c1, zi);
    H[2][q] = mul(c2, zi);
    H[3][q] = mul(c3, zi);
  }
  const Hc = H.map((col) => cosetInterpolate(col, GENERATOR));
  for (let comp = 0; comp < 4; comp++)
    for (let i = K * N; i < L; i++)
      if (Hc[comp][i] !== 0) throw new Error("composition degree too high: the trace does not satisfy the AIR");
  lap("composition");
  // chunk k = coefficients [kN, (k+1)N), each evaluated on the LDE coset
  const chunkCoeffs: Uint32Array[][] = []; // [k][component]
  const chunkLde: Uint32Array[][] = [];
  for (let k = 0; k < K; k++) {
    const cc = Hc.map((col) => col.slice(k * N, (k + 1) * N));
    chunkCoeffs.push(cc);
    chunkLde.push(cc.map((col) => cosetEvaluate(col, logL, GENERATOR)));
  }
  const compLeaves: Bytes[] = new Array(L);
  const scratchC = new Array<number>(4 * K);
  for (let q = 0; q < L; q++) {
    for (let k = 0; k < K; k++) for (let comp = 0; comp < 4; comp++) scratchC[4 * k + comp] = chunkLde[k][comp][q];
    compLeaves[q] = keccak(encodeU32s(scratchC));
  }
  const compTree = new MerkleTree(compLeaves);
  tr.absorb(compTree.root);

  lap("compCommit");
  // 3. out-of-domain evaluations
  const z = sampleOod(tr);
  const zw = scale4(rootOfUnity(air.logN), z);
  const traceZ = traceCoeffs.map((cf) => evalBaseAt(cf, z));
  const traceZW = traceCoeffs.map((cf) => evalBaseAt(cf, zw));
  const fixedZ = s.fixedCoeffs.map((cf) => evalBaseAt(cf, z));
  const compZ = chunkCoeffs.map((cc) => evalExtAt(cc, z));
  tr.absorb(encodeFp4s([...traceZ, ...traceZW, ...fixedZ, ...compZ]));
  const gamma = tr.sampleFp4();

  lap("ood");
  // 4. DEEP quotient on the LDE domain
  const nT = air.numTrace;
  const nF = air.numFixed;
  const gp = powers4(gamma, 2 * nT + nF + K);
  // constant parts
  let constZ: Fp4 = ZERO4;
  for (let j = 0; j < nT; j++) constZ = add4(constZ, mul4(gp[j], traceZ[j]));
  for (let j = 0; j < nF; j++) constZ = add4(constZ, mul4(gp[2 * nT + j], fixedZ[j]));
  for (let k = 0; k < K; k++) constZ = add4(constZ, mul4(gp[2 * nT + nF + k], compZ[k]));
  let constZW: Fp4 = ZERO4;
  for (let j = 0; j < nT; j++) constZW = add4(constZW, mul4(gp[nT + j], traceZW[j]));

  const wL = rootOfUnity(logL);
  const xs = new Uint32Array(L);
  for (let q = 0, x = GENERATOR; q < L; q++, x = mul(x, wL)) xs[q] = x;
  const denZ: Fp4[] = new Array(L);
  const denZW: Fp4[] = new Array(L);
  for (let q = 0; q < L; q++) {
    denZ[q] = sub4([xs[q], 0, 0, 0], z);
    denZW[q] = sub4([xs[q], 0, 0, 0], zw);
  }
  const invZ = batchInv4(denZ);
  const invZW = batchInv4(denZW);
  let layer: Fp4[] = new Array(L);
  for (let q = 0; q < L; q++) {
    let a0 = 0,
      a1 = 0,
      a2 = 0,
      a3 = 0; // Σ over z-terms
    let b0 = 0,
      b1 = 0,
      b2 = 0,
      b3 = 0; // Σ over zω-terms
    for (let j = 0; j < nT; j++) {
      const v = traceLde[j][q];
      const g1 = gp[j];
      a0 = add(a0, mul(v, g1[0]));
      a1 = add(a1, mul(v, g1[1]));
      a2 = add(a2, mul(v, g1[2]));
      a3 = add(a3, mul(v, g1[3]));
      const g2 = gp[nT + j];
      b0 = add(b0, mul(v, g2[0]));
      b1 = add(b1, mul(v, g2[1]));
      b2 = add(b2, mul(v, g2[2]));
      b3 = add(b3, mul(v, g2[3]));
    }
    for (let j = 0; j < nF; j++) {
      const v = s.fixedLde[j][q];
      const g1 = gp[2 * nT + j];
      a0 = add(a0, mul(v, g1[0]));
      a1 = add(a1, mul(v, g1[1]));
      a2 = add(a2, mul(v, g1[2]));
      a3 = add(a3, mul(v, g1[3]));
    }
    let A: Fp4 = [a0, a1, a2, a3];
    for (let k = 0; k < K; k++) {
      const h: Fp4 = [chunkLde[k][0][q], chunkLde[k][1][q], chunkLde[k][2][q], chunkLde[k][3][q]];
      A = add4(A, mul4(gp[2 * nT + nF + k], h));
    }
    const num1 = sub4(A, constZ);
    const num2 = sub4([b0, b1, b2, b3], constZW);
    layer[q] = add4(mul4(num1, invZ[q]), mul4(num2, invZW[q]));
  }

  lap("deep");
  // 5. FRI commit phase
  const friTrees: MerkleTree[] = [];
  const friLayers: Fp4[][] = [];
  let shift = GENERATOR;
  for (let li = 0; li < lay.friLogSizes.length; li++) {
    const size = layer.length;
    const M = size / FOLD;
    const leaves: Bytes[] = new Array(M);
    for (let tIdx = 0; tIdx < M; tIdx++) {
      const vals: Fp4[] = [];
      for (let j = 0; j < FOLD; j++) vals.push(layer[tIdx + j * M]);
      leaves[tIdx] = keccak(encodeFp4s(vals));
    }
    const tree = new MerkleTree(leaves);
    friTrees.push(tree);
    friLayers.push(layer);
    tr.absorb(tree.root);
    const beta = tr.sampleFp4();
    // fold
    const w = rootOfUnity(Math.log2(size));
    const xInvs: number[] = new Array(M);
    for (let tIdx = 0, x = shift; tIdx < M; tIdx++, x = mul(x, w)) xInvs[tIdx] = x;
    const xInvArr = batchInvNumbers(xInvs);
    const next: Fp4[] = new Array(M);
    for (let tIdx = 0; tIdx < M; tIdx++) {
      const vals: Fp4[] = [];
      for (let j = 0; j < FOLD; j++) vals.push(layer[tIdx + j * M]);
      next[tIdx] = foldCoset(vals, xInvArr[tIdx], beta);
    }
    layer = next;
    shift = pow(shift, FOLD);
  }
  // final polynomial: interpolate the last layer on its coset
  const finalComps = [0, 1, 2, 3].map((comp) =>
    cosetInterpolate(Uint32Array.from(layer, (v) => v[comp]), shift),
  );
  for (let comp = 0; comp < 4; comp++)
    for (let i = lay.finalCoeffs; i < layer.length; i++)
      if (finalComps[comp][i] !== 0) throw new Error("FRI final polynomial degree too high (prover bug)");
  const finalPoly: Fp4[] = [];
  for (let i = 0; i < lay.finalCoeffs; i++)
    finalPoly.push([finalComps[0][i], finalComps[1][i], finalComps[2][i], finalComps[3][i]]);
  tr.absorb(encodeFp4s(finalPoly));

  lap("fri");
  // 6. grinding + queries
  const nonce = tr.grind(params.grindingBits);
  lap("grind");
  const positions = tr.sampleIndices(params.numQueries, logL);
  const friIdx: number[][] = friLayers.map(() => []);
  const queries: QueryOpening[] = positions.map((q) => {
    const fri: { leaf: Fp4[] }[] = [];
    let qi = q;
    for (let li = 0; li < friLayers.length; li++) {
      const M = friLayers[li].length / FOLD;
      const tIdx = qi % M;
      const leaf: Fp4[] = [];
      for (let j = 0; j < FOLD; j++) leaf.push(friLayers[li][tIdx + j * M]);
      fri.push({ leaf });
      friIdx[li].push(tIdx);
      qi = tIdx;
    }
    const compRow: Fp4[] = [];
    for (let k = 0; k < K; k++) compRow.push([chunkLde[k][0][q], chunkLde[k][1][q], chunkLde[k][2][q], chunkLde[k][3][q]]);
    return {
      traceRow: traceLde.map((col) => col[q]),
      fixedRow: s.fixedLde.map((col) => col[q]),
      compRow,
      fri,
    };
  });
  const siblings = [
    ...multiOpen(traceTree, positions),
    ...multiOpen(s.fixedTree, positions),
    ...multiOpen(compTree, positions),
    ...friTrees.flatMap((t, li) => multiOpen(t, friIdx[li])),
  ];

  lap("queries");
  return {
    traceRoot: traceTree.root,
    compRoot: compTree.root,
    traceZ,
    traceZW,
    fixedZ,
    compZ,
    friRoots: friTrees.map((t) => t.root),
    finalPoly,
    nonce,
    queries,
    siblings,
  };
}

function batchInvNumbers(xs: number[]): number[] {
  const n = xs.length;
  const pre = new Array<number>(n);
  let acc = 1;
  for (let i = 0; i < n; i++) {
    pre[i] = acc;
    acc = mul(acc, xs[i]);
  }
  let t = inv(acc);
  const out = new Array<number>(n);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = mul(t, pre[i]);
    t = mul(t, xs[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Verifier (reference implementation; the Solidity verifier follows it step by step)

export interface VerifierKey {
  air: Air;
  params: StarkParams;
  layout: Layout;
  fixedRoot: Bytes;
  circuitSeed: Bytes;
}

export function verifierKey(s: Setup): VerifierKey {
  return { air: s.air, params: s.params, layout: s.layout, fixedRoot: s.fixedRoot, circuitSeed: s.circuitSeed };
}

export class VerifyError extends Error {}

function fail(msg: string): never {
  throw new VerifyError(msg);
}

export function verify(vk: VerifierKey, proof: Proof, publics: number[], extra: Bytes = new Uint8Array(32)): true {
  const { air, params, layout: lay } = vk;
  const { N, L, logL, K } = lay;
  const nT = air.numTrace;
  const nF = air.numFixed;
  if (publics.length !== air.numPublic) fail("public input count");
  for (const x of publics) if (!Number.isInteger(x) || x < 0 || x >= P) fail("public input out of range");
  if (proof.traceZ.length !== nT || proof.traceZW.length !== nT || proof.fixedZ.length !== nF || proof.compZ.length !== K)
    fail("OOD shape");
  if (proof.friRoots.length !== lay.friLogSizes.length || proof.finalPoly.length !== lay.finalCoeffs) fail("FRI shape");
  if (proof.queries.length !== params.numQueries) fail("query count");
  // every field element of the proof must be canonical, exactly as the on-chain verifier demands
  const canon = (v: Fp4): boolean => v.length === 4 && v.every((c) => Number.isInteger(c) && c >= 0 && c < P);
  for (const v of [...proof.traceZ, ...proof.traceZW, ...proof.fixedZ, ...proof.compZ, ...proof.finalPoly])
    if (!canon(v)) fail("OOD / final value out of range");
  for (const o of proof.queries) for (const v of o.compRow) if (!canon(v)) fail("composition opening out of range");

  const tr = startTranscript(vk.circuitSeed, publics, extra);
  tr.absorb(proof.traceRoot);
  const alpha = tr.sampleFp4();
  tr.absorb(proof.compRoot);
  const z = sampleOod(tr);
  const zw = scale4(rootOfUnity(air.logN), z);
  tr.absorb(encodeFp4s([...proof.traceZ, ...proof.traceZW, ...proof.fixedZ, ...proof.compZ]));
  const gamma = tr.sampleFp4();

  // composition consistency at z
  const vals = evalFp4(air.constraints, proof.traceZ, proof.traceZW, proof.fixedZ, publics);
  let C: Fp4 = ZERO4;
  let a: Fp4 = ONE4;
  for (const v of vals) {
    C = add4(C, mul4(a, v));
    a = mul4(a, alpha);
  }
  const zN = pow4(z, N);
  let Hz: Fp4 = ZERO4;
  let zkN: Fp4 = ONE4;
  for (let k = 0; k < K; k++) {
    Hz = add4(Hz, mul4(zkN, proof.compZ[k]));
    zkN = mul4(zkN, zN);
  }
  if (!eq4(C, mul4(Hz, sub4(zN, ONE4)))) fail("composition polynomial does not match the constraints at z");

  // FRI challenges
  const betas: Fp4[] = [];
  for (const root of proof.friRoots) {
    tr.absorb(root);
    betas.push(tr.sampleFp4());
  }
  tr.absorb(encodeFp4s(proof.finalPoly));
  if (!tr.checkGrind(params.grindingBits, proof.nonce)) fail("grinding");
  const positions = tr.sampleIndices(params.numQueries, logL);

  // DEEP constants
  const gp = powers4(gamma, 2 * nT + nF + K);
  let constZ: Fp4 = ZERO4;
  for (let j = 0; j < nT; j++) constZ = add4(constZ, mul4(gp[j], proof.traceZ[j]));
  for (let j = 0; j < nF; j++) constZ = add4(constZ, mul4(gp[2 * nT + j], proof.fixedZ[j]));
  for (let k = 0; k < K; k++) constZ = add4(constZ, mul4(gp[2 * nT + nF + k], proof.compZ[k]));
  let constZW: Fp4 = ZERO4;
  for (let j = 0; j < nT; j++) constZW = add4(constZW, mul4(gp[nT + j], proof.traceZW[j]));

  const wL = rootOfUnity(logL);
  if (proof.queries.length !== params.numQueries) fail("opening shape");
  type Opened = { index: number; hash: Bytes };
  const traceOpen: Opened[] = [];
  const fixedOpen: Opened[] = [];
  const compOpen: Opened[] = [];
  const friOpen: Opened[][] = lay.friLogSizes.map(() => []);
  positions.forEach((q, qi) => {
    const o = proof.queries[qi];
    if (o.traceRow.length !== nT || o.fixedRow.length !== nF || o.compRow.length !== K || o.fri.length !== lay.friLogSizes.length)
      fail("opening shape");
    for (const v of [...o.traceRow, ...o.fixedRow]) if (!(v >= 0 && v < P)) fail("opening out of range");
    traceOpen.push({ index: q, hash: keccak(encodeU32s(o.traceRow)) });
    fixedOpen.push({ index: q, hash: keccak(encodeU32s(o.fixedRow)) });
    compOpen.push({ index: q, hash: keccak(encodeFp4s(o.compRow)) });

    const x = mul(GENERATOR, pow(wL, q));
    let A: Fp4 = ZERO4;
    let B: Fp4 = ZERO4;
    for (let j = 0; j < nT; j++) {
      A = add4(A, scale4(o.traceRow[j], gp[j]));
      B = add4(B, scale4(o.traceRow[j], gp[nT + j]));
    }
    for (let j = 0; j < nF; j++) A = add4(A, scale4(o.fixedRow[j], gp[2 * nT + j]));
    for (let k = 0; k < K; k++) A = add4(A, mul4(gp[2 * nT + nF + k], o.compRow[k]));
    const xz = sub4([x, 0, 0, 0], z);
    const xzw = sub4([x, 0, 0, 0], zw);
    const [iz, izw] = batchInv4([xz, xzw]);
    let value = add4(mul4(sub4(A, constZ), iz), mul4(sub4(B, constZW), izw));

    // FRI query phase
    let qcur = q;
    let shift = GENERATOR;
    for (let li = 0; li < lay.friLogSizes.length; li++) {
      const logSize = lay.friLogSizes[li];
      const M = (1 << logSize) / FOLD;
      const tIdx = qcur % M;
      const jIdx = Math.floor(qcur / M);
      const op = o.fri[li];
      if (!op || op.leaf.length !== FOLD) fail("FRI opening shape");
      for (const v of op.leaf) for (const c of v) if (!(c >= 0 && c < P)) fail("FRI value out of range");
      if (!eq4(op.leaf[jIdx], value)) fail(`FRI layer ${li} value mismatch`);
      friOpen[li].push({ index: tIdx, hash: keccak(encodeFp4s(op.leaf)) });
      const xt = mul(shift, pow(rootOfUnity(logSize), tIdx));
      value = foldCoset(op.leaf, inv(xt), betas[li]);
      qcur = tIdx;
      shift = pow(shift, FOLD);
    }
    // final polynomial at the folded point
    const finalLog = (lay.friLogSizes.at(-1) ?? logL + 3) - 3;
    const xf = mul(shift, pow(rootOfUnity(finalLog), qcur));
    let pf: Fp4 = ZERO4;
    for (let i = proof.finalPoly.length - 1; i >= 0; i--) pf = add4(scale4(xf, pf), proof.finalPoly[i]);
    if (!eq4(pf, value)) fail("FRI final polynomial mismatch");
  });

  // every opening against its commitment, consuming the sibling stream exactly
  let pos = 0;
  const open = (root: Bytes, depth: number, leaves: Opened[], what: string) => {
    pos = multiVerify(root, depth, leaves, proof.siblings, pos);
    if (pos < 0) fail(`${what} Merkle path`);
  };
  open(proof.traceRoot, logL, traceOpen, "trace");
  open(vk.fixedRoot, logL, fixedOpen, "fixed");
  open(proof.compRoot, logL, compOpen, "composition");
  lay.friLogSizes.forEach((ls, li) => open(proof.friRoots[li], ls - 3, friOpen[li], `FRI layer ${li}`));
  if (pos !== proof.siblings.length) fail("unused Merkle siblings");
  return true;
}
