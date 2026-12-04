/**
 * BabyBear prime field (p = 15·2^27 + 1) and its quartic extension Fp4 = Fp[x]/(x^4 − 11).
 *
 * Base elements are plain JS numbers in [0, p). A product of two elements is up to 2^62, past the 2^53 that a
 * double holds exactly, so `mul` splits one factor into 16-bit halves: every intermediate stays below 2^48.
 *
 * Extension elements are 4-tuples [c0, c1, c2, c3] meaning c0 + c1·x + c2·x² + c3·x³. Challenges and the
 * out-of-domain point live in Fp4 (≈ 124 bits), so the field never limits soundness below the FRI bound.
 */

export const P = 2013265921; // 2^31 − 2^27 + 1
export const TWO_ADICITY = 27;
/** Generator of the multiplicative group Fp* (checked in tests). Also used as the LDE coset shift. */
export const GENERATOR = 31;
/** Non-residue W: x^4 − W is irreducible because W is a non-square and p ≡ 1 mod 4 (checked in tests). */
export const W = 11;

export function add(a: number, b: number): number {
  const s = a + b;
  return s >= P ? s - P : s;
}

export function sub(a: number, b: number): number {
  const s = a - b;
  return s < 0 ? s + P : s;
}

export function neg(a: number): number {
  return a === 0 ? 0 : P - a;
}

export const INV_P = 1 / P;

/**
 * Exact product mod p for a, b in [0, p). The double a·b is off from the true product by at most 2^9, so
 * q = round(a·b/p) is the nearest quotient up to an error far below 1/2·p: the true remainder a·b − q·p lies
 * strictly inside (−2^31, 2^31). Its low 32 bits come out exactly from Math.imul, so a signed 32-bit view of
 * them is the remainder itself. (A `%` on values above 2^31 drops V8 into a slow fmod path; this does not.)
 */
export function mul(a: number, b: number): number {
  const r = (Math.imul(a, b) - Math.imul(Math.round(a * b * INV_P), P)) | 0;
  return r < 0 ? r + P : r;
}

export function pow(a: number, e: number | bigint): number {
  let r = 1;
  let b = a % P;
  let x = BigInt(e);
  while (x > 0n) {
    if (x & 1n) r = mul(r, b);
    b = mul(b, b);
    x >>= 1n;
  }
  return r;
}

export function inv(a: number): number {
  if (a === 0) throw new Error("inverse of zero");
  return pow(a, P - 2);
}

/** Montgomery batch inversion: n inverses for the price of one inverse and 3(n−1) products. */
export function batchInv(xs: ArrayLike<number>): Uint32Array {
  const n = xs.length;
  const out = new Uint32Array(n);
  if (n === 0) return out;
  const pre = new Uint32Array(n);
  let acc = 1;
  for (let i = 0; i < n; i++) {
    if (xs[i] === 0) throw new Error("inverse of zero");
    pre[i] = acc;
    acc = mul(acc, xs[i]);
  }
  let t = inv(acc);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = mul(t, pre[i]);
    t = mul(t, xs[i]);
  }
  return out;
}

/** Canonical reduction of an arbitrary non-negative bigint or number into [0, p). */
export function reduce(x: number | bigint): number {
  const r = BigInt(x) % BigInt(P);
  return Number(r < 0n ? r + BigInt(P) : r);
}

/** Primitive 2^log-th root of unity. */
export function rootOfUnity(log: number): number {
  if (log > TWO_ADICITY) throw new Error(`no 2^${log}-th root of unity in BabyBear`);
  const top = pow(GENERATOR, (P - 1) / 2 ** TWO_ADICITY);
  return pow(top, 2 ** (TWO_ADICITY - log));
}

// ---------------------------------------------------------------------------------------------------------
// Fp4

export type Fp4 = [number, number, number, number];

export const ZERO4: Fp4 = [0, 0, 0, 0];
export const ONE4: Fp4 = [1, 0, 0, 0];

export function fp4(c0: number, c1 = 0, c2 = 0, c3 = 0): Fp4 {
  return [c0, c1, c2, c3];
}

export function add4(a: Fp4, b: Fp4): Fp4 {
  return [add(a[0], b[0]), add(a[1], b[1]), add(a[2], b[2]), add(a[3], b[3])];
}

export function sub4(a: Fp4, b: Fp4): Fp4 {
  return [sub(a[0], b[0]), sub(a[1], b[1]), sub(a[2], b[2]), sub(a[3], b[3])];
}

export function neg4(a: Fp4): Fp4 {
  return [neg(a[0]), neg(a[1]), neg(a[2]), neg(a[3])];
}

export function mul4(a: Fp4, b: Fp4): Fp4 {
  const [a0, a1, a2, a3] = a;
  const [b0, b1, b2, b3] = b;
  // Exact products are < 2^62; sum them as bigints would be slow, so reduce each product first.
  const c0 = add(mul(a0, b0), mul(W, add(add(mul(a1, b3), mul(a2, b2)), mul(a3, b1))));
  const c1 = add(add(mul(a0, b1), mul(a1, b0)), mul(W, add(mul(a2, b3), mul(a3, b2))));
  const c2 = add(add(add(mul(a0, b2), mul(a1, b1)), mul(a2, b0)), mul(W, mul(a3, b3)));
  const c3 = add(add(mul(a0, b3), mul(a1, b2)), add(mul(a2, b1), mul(a3, b0)));
  return [c0, c1, c2, c3];
}

/** Base element times extension element. */
export function scale4(s: number, a: Fp4): Fp4 {
  return [mul(s, a[0]), mul(s, a[1]), mul(s, a[2]), mul(s, a[3])];
}

export function pow4(a: Fp4, e: number | bigint): Fp4 {
  let r: Fp4 = ONE4;
  let b = a;
  let x = BigInt(e);
  while (x > 0n) {
    if (x & 1n) r = mul4(r, b);
    b = mul4(b, b);
    x >>= 1n;
  }
  return r;
}

export function eq4(a: Fp4, b: Fp4): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

export function isZero4(a: Fp4): boolean {
  return a[0] === 0 && a[1] === 0 && a[2] === 0 && a[3] === 0;
}

// Frobenius: φ(x^i) = x^(i·p) = x^i · W^(i(p−1)/4). FROB[k][i] is the factor for φ^k on x^i.
const FROB: number[][] = (() => {
  const t: number[][] = [];
  let pk = 1n; // p^k
  for (let k = 0; k < 4; k++) {
    const row: number[] = [];
    for (let i = 0; i < 4; i++) row.push(pow(W, ((BigInt(i) * (pk - 1n)) / 4n) % BigInt(P - 1)));
    t.push(row);
    pk *= BigInt(P);
  }
  return t;
})();

export function frobenius4(a: Fp4, k: number): Fp4 {
  const f = FROB[k % 4];
  return [a[0], mul(a[1], f[1]), mul(a[2], f[2]), mul(a[3], f[3])];
}

/** a^{-1} = φ(a)φ²(a)φ³(a) / N(a), where the norm N(a) = a·φ(a)·φ²(a)·φ³(a) lies in Fp. */
export function inv4(a: Fp4): Fp4 {
  if (isZero4(a)) throw new Error("inverse of zero in Fp4");
  const b = mul4(mul4(frobenius4(a, 1), frobenius4(a, 2)), frobenius4(a, 3));
  const norm = mul4(a, b);
  // norm[1..3] are zero by construction
  return scale4(inv(norm[0]), b);
}

export function batchInv4(xs: Fp4[]): Fp4[] {
  const n = xs.length;
  const out: Fp4[] = new Array(n);
  if (n === 0) return out;
  const pre: Fp4[] = new Array(n);
  let acc: Fp4 = ONE4;
  for (let i = 0; i < n; i++) {
    pre[i] = acc;
    acc = mul4(acc, xs[i]);
  }
  let t = inv4(acc);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = mul4(t, pre[i]);
    t = mul4(t, xs[i]);
  }
  return out;
}
