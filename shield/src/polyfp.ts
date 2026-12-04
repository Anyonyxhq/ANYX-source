import { P, mul, add, sub, inv, neg } from "./field.js";

/**
 * Small dense-polynomial and matrix helpers over BabyBear, used only for parameter checks (the Poseidon2
 * internal-matrix condition and the Fp4 modulus). Polynomials are coefficient arrays, lowest degree first.
 */

export type Poly = number[];

export function trim(a: Poly): Poly {
  let n = a.length;
  while (n > 0 && a[n - 1] === 0) n--;
  return a.slice(0, n);
}

export function polyMul(a: Poly, b: Poly): Poly {
  if (a.length === 0 || b.length === 0) return [];
  const out = new Array<number>(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === 0) continue;
    for (let j = 0; j < b.length; j++) out[i + j] = add(out[i + j], mul(a[i], b[j]));
  }
  return trim(out);
}

export function polySub(a: Poly, b: Poly): Poly {
  const n = Math.max(a.length, b.length);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(sub(a[i] ?? 0, b[i] ?? 0));
  return trim(out);
}

/** Remainder of a mod m (m need not be monic). */
export function polyMod(a: Poly, m: Poly): Poly {
  m = trim(m);
  if (m.length === 0) throw new Error("division by zero polynomial");
  const r = trim(a.slice());
  const lcInv = inv(m[m.length - 1]);
  while (r.length >= m.length) {
    const f = mul(r[r.length - 1], lcInv);
    const shift = r.length - m.length;
    for (let i = 0; i < m.length; i++) r[shift + i] = sub(r[shift + i], mul(f, m[i]));
    r.pop();
    while (r.length > 0 && r[r.length - 1] === 0) r.pop();
  }
  return r;
}

export function polyGcd(a: Poly, b: Poly): Poly {
  a = trim(a);
  b = trim(b);
  while (b.length > 0) {
    const r = polyMod(a, b);
    a = b;
    b = r;
  }
  if (a.length === 0) return a;
  const c = inv(a[a.length - 1]);
  return a.map((x) => mul(x, c));
}

export function polyPowMod(base: Poly, e: bigint, m: Poly): Poly {
  let r: Poly = [1];
  let b = polyMod(base, m);
  while (e > 0n) {
    if (e & 1n) r = polyMod(polyMul(r, b), m);
    b = polyMod(polyMul(b, b), m);
    e >>= 1n;
  }
  return r;
}

/**
 * Rabin's test for a polynomial of degree n whose only prime divisors of n are given: f is irreducible iff
 * x^(p^n) ≡ x (mod f) and gcd(x^(p^(n/q)) − x, f) = 1 for every prime q | n.
 */
export function isIrreducible(f: Poly, primeDivisorsOfDegree: number[]): boolean {
  f = trim(f);
  const n = f.length - 1;
  if (n < 1) return false;
  const X: Poly = [0, 1];
  const frob: Poly[] = [X]; // frob[i] = x^(p^i) mod f
  for (let i = 1; i <= n; i++) frob.push(polyPowMod(frob[i - 1], BigInt(P), f));
  if (polySub(frob[n], polyMod(X, f)).length !== 0) return false;
  for (const q of primeDivisorsOfDegree) {
    const g = polyGcd(polySub(frob[n / q], X), f);
    if (g.length !== 1) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------
// Matrices

export type Mat = number[][];

export function matMul(a: Mat, b: Mat): Mat {
  const n = a.length;
  const out: Mat = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let k = 0; k < n; k++) {
      const aik = a[i][k];
      if (aik === 0) continue;
      for (let j = 0; j < n; j++) out[i][j] = add(out[i][j], mul(aik, b[k][j]));
    }
  return out;
}

/** Characteristic polynomial det(xI − A) by Faddeev–LeVerrier (valid since p > n). Monic, low → high. */
export function charPoly(a: Mat): Poly {
  const n = a.length;
  const c = new Array<number>(n + 1).fill(0);
  c[n] = 1;
  let m: Mat = Array.from({ length: n }, () => new Array<number>(n).fill(0)); // M_0 = 0
  for (let k = 1; k <= n; k++) {
    // M_k = A·M_{k−1} + c_{n−k+1}·I
    const am = matMul(a, m);
    for (let i = 0; i < n; i++) am[i][i] = add(am[i][i], c[n - k + 1]);
    m = am;
    // c_{n−k} = −tr(A·M_k)/k
    const amk = matMul(a, m);
    let tr = 0;
    for (let i = 0; i < n; i++) tr = add(tr, amk[i][i]);
    c[n - k] = mul(neg(tr), inv(k));
  }
  return c;
}
