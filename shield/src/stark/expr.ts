import { P, mul, add, sub, reduce, add4, sub4, mul4, neg4, pow4, type Fp4 } from "../field.js";

/**
 * Constraint expressions: one source of truth for the prover (base field, every LDE point), the TypeScript
 * verifier (Fp4, at the out-of-domain point) and the generated Solidity verifier.
 *
 * Expressions form a DAG. Sub-expressions shared by reference (e.g. one S-box output used by 16 lanes of a
 * linear layer) are computed once by every evaluator and by the code generators.
 */

export type Expr =
  | { op: "const"; v: number }
  | { op: "trace"; col: number; next: boolean }
  | { op: "fixed"; col: number }
  | { op: "pub"; idx: number }
  | { op: "add" | "sub" | "mul"; a: Expr; b: Expr }
  | { op: "neg"; a: Expr }
  | { op: "pow"; a: Expr; e: number };

export const ZERO: Expr = { op: "const", v: 0 };
export const ONE: Expr = { op: "const", v: 1 };

export function c(v: number | bigint): Expr {
  const r = reduce(v);
  if (r === 0) return ZERO;
  if (r === 1) return ONE;
  return { op: "const", v: r };
}

export const t = (col: number): Expr => ({ op: "trace", col, next: false });
export const tn = (col: number): Expr => ({ op: "trace", col, next: true });
export const f = (col: number): Expr => ({ op: "fixed", col });
export const pub = (idx: number): Expr => ({ op: "pub", idx });

function isConst(e: Expr, v: number): boolean {
  return e.op === "const" && e.v === v;
}

export function plus(a: Expr, b: Expr): Expr {
  if (isConst(a, 0)) return b;
  if (isConst(b, 0)) return a;
  if (a.op === "const" && b.op === "const") return c(add(a.v, b.v));
  return { op: "add", a, b };
}

export function minus(a: Expr, b: Expr): Expr {
  if (isConst(b, 0)) return a;
  if (a.op === "const" && b.op === "const") return c(sub(a.v, b.v));
  return { op: "sub", a, b };
}

export function times(a: Expr, b: Expr): Expr {
  if (isConst(a, 0) || isConst(b, 0)) return ZERO;
  if (isConst(a, 1)) return b;
  if (isConst(b, 1)) return a;
  if (a.op === "const" && b.op === "const") return c(mul(a.v, b.v));
  return { op: "mul", a, b };
}

export function negate(a: Expr): Expr {
  if (a.op === "const") return c(a.v === 0 ? 0 : P - a.v);
  return { op: "neg", a };
}

export function power(a: Expr, e: number): Expr {
  if (e === 0) return ONE;
  if (e === 1) return a;
  return { op: "pow", a, e };
}

export function sum(xs: Expr[]): Expr {
  return xs.reduce((acc, x) => plus(acc, x), ZERO);
}

/** Polynomial degree in the trace/fixed columns (each column counts 1). */
export function degree(e: Expr, memo = new Map<Expr, number>()): number {
  const hit = memo.get(e);
  if (hit !== undefined) return hit;
  let d: number;
  switch (e.op) {
    case "const":
    case "pub":
      d = 0;
      break;
    case "trace":
    case "fixed":
      d = 1;
      break;
    case "add":
    case "sub":
      d = Math.max(degree(e.a, memo), degree(e.b, memo));
      break;
    case "mul":
      d = degree(e.a, memo) + degree(e.b, memo);
      break;
    case "neg":
      d = degree(e.a, memo);
      break;
    case "pow":
      d = degree(e.a, memo) * e.e;
      break;
  }
  memo.set(e, d);
  return d;
}

/** Topological order of every distinct node reachable from the roots (children first). */
export function topo(roots: Expr[]): Expr[] {
  const seen = new Set<Expr>();
  const order: Expr[] = [];
  const visit = (e: Expr): void => {
    if (seen.has(e)) return;
    seen.add(e);
    if (e.op === "add" || e.op === "sub" || e.op === "mul") {
      visit(e.a);
      visit(e.b);
    } else if (e.op === "neg" || e.op === "pow") visit(e.a);
    order.push(e);
  };
  for (const r of roots) visit(r);
  return order;
}

// ---------------------------------------------------------------------------------------------------------
// Fp4 evaluation (verifier side)

export function evalFp4(roots: Expr[], traceZ: Fp4[], traceZW: Fp4[], fixedZ: Fp4[], pubs: number[]): Fp4[] {
  const val = new Map<Expr, Fp4>();
  for (const e of topo(roots)) {
    let v: Fp4;
    switch (e.op) {
      case "const":
        v = [e.v, 0, 0, 0];
        break;
      case "pub":
        v = [pubs[e.idx], 0, 0, 0];
        break;
      case "trace":
        v = e.next ? traceZW[e.col] : traceZ[e.col];
        break;
      case "fixed":
        v = fixedZ[e.col];
        break;
      case "add":
        v = add4(val.get(e.a)!, val.get(e.b)!);
        break;
      case "sub":
        v = sub4(val.get(e.a)!, val.get(e.b)!);
        break;
      case "mul":
        v = mul4(val.get(e.a)!, val.get(e.b)!);
        break;
      case "neg":
        v = neg4(val.get(e.a)!);
        break;
      case "pow":
        v = pow4(val.get(e.a)!, e.e);
        break;
    }
    val.set(e, v);
  }
  return roots.map((r) => val.get(r)!);
}

// ---------------------------------------------------------------------------------------------------------
// Base-field evaluator compiled to a JS function (prover side, called once per LDE point)

/**
 * Returns `(T, F, q, qn, PUB, OUT) => void` that writes every constraint value at row q into OUT.
 * T[col][q] is the current row, T[col][qn] the next row, F[col][q] the fixed columns.
 */
export type CompiledEval = (
  T: Uint32Array[],
  F: Uint32Array[],
  q: number,
  qn: number,
  PUB: number[],
  OUT: Uint32Array,
) => void;

const compiled = new WeakMap<Expr[], CompiledEval>();

/**
 * Compiled once per constraint list and reused: a fresh `new Function` on every proof would hand V8 a new
 * call target each time and throw away the optimized code of every caller.
 */
export function compileBase(roots: Expr[]): CompiledEval {
  let f = compiled.get(roots);
  if (!f) compiled.set(roots, (f = compileBaseUncached(roots)));
  return f;
}

function compileBaseUncached(roots: Expr[]): CompiledEval {
  const order = topo(roots);
  const name = new Map<Expr, string>();
  const lines: string[] = [];
  let k = 0;
  for (const e of order) {
    let src: string;
    switch (e.op) {
      case "const":
        name.set(e, String(e.v));
        continue;
      case "pub":
        name.set(e, `PUB[${e.idx}]`);
        continue;
      case "trace":
        src = `T[${e.col}][${e.next ? "qn" : "q"}]`;
        break;
      case "fixed":
        src = `F[${e.col}][q]`;
        break;
      case "add":
        src = `A(${name.get(e.a)}, ${name.get(e.b)})`;
        break;
      case "sub":
        src = `S(${name.get(e.a)}, ${name.get(e.b)})`;
        break;
      case "mul":
        src = `M(${name.get(e.a)}, ${name.get(e.b)})`;
        break;
      case "neg":
        src = `N(${name.get(e.a)})`;
        break;
      case "pow":
        src = powSource(name.get(e.a)!, e.e);
        break;
    }
    const v = `v${k++}`;
    lines.push(`const ${v} = ${src};`);
    name.set(e, v);
  }
  roots.forEach((r, i) => lines.push(`OUT[${i}] = ${name.get(r)};`));
  const body = `
    const P = ${P};
    const IP = 1 / P;
    const M = (a, b) => { const r = (Math.imul(a, b) - Math.imul(Math.round(a * b * IP), P)) | 0; return r < 0 ? r + P : r; };
    const A = (a, b) => { const s = a + b; return s >= P ? s - P : s; };
    const S = (a, b) => { const s = a - b; return s < 0 ? s + P : s; };
    const N = (a) => (a === 0 ? 0 : P - a);
    return function (T, F, q, qn, PUB, OUT) {
      ${lines.join("\n      ")}
    };`;
  return new Function(body)() as CompiledEval;
}

function powSource(x: string, e: number): string {
  // square-and-multiply unrolled into nested M() calls
  if (e === 1) return x;
  if (e === 2) return `M(${x}, ${x})`;
  if (e === 3) return `M(M(${x}, ${x}), ${x})`;
  if (e === 7) return `((x2) => { const x3 = M(x2, ${x}); return M(M(x3, x3), ${x}); })(M(${x}, ${x}))`;
  let acc = "1";
  let base = x;
  let n = e;
  const parts: string[] = [];
  while (n > 0) {
    if (n & 1) parts.push(base);
    base = `M(${base}, ${base})`;
    n >>= 1;
  }
  for (const p of parts) acc = acc === "1" ? p : `M(${acc}, ${p})`;
  return acc;
}
