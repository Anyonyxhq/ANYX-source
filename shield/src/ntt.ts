import { P, INV_P, mul, add, inv, rootOfUnity } from "./field.js";

/**
 * Radix-2 number-theoretic transforms over BabyBear on Uint32Array.
 *
 * Conventions:
 * - `ntt(coeffs)` returns evaluations at ω^0, ω^1, …, ω^(n−1) in natural order, ω = rootOfUnity(log n).
 * - `intt(evals)` is the exact inverse.
 * - `cosetEvaluate(coeffs, log, shift)` evaluates a polynomial on shift·⟨ω⟩ of size 2^log (zero padding).
 */

const twiddleCache = new Map<number, Uint32Array>();

/** Powers ω^0 … ω^(n/2 − 1) for a size-n transform. Cached per (log, direction). */
function twiddles(log: number, inverse: boolean): Uint32Array {
  const key = inverse ? -log - 1 : log;
  let t = twiddleCache.get(key);
  if (t) return t;
  const n = 1 << log;
  let w = rootOfUnity(log);
  if (inverse) w = inv(w);
  t = new Uint32Array(Math.max(1, n >> 1));
  let x = 1;
  for (let i = 0; i < n >> 1; i++) {
    t[i] = x;
    x = mul(x, w);
  }
  twiddleCache.set(key, t);
  return t;
}

export function bitReverse(a: Uint32Array | number[]): void {
  const n = a.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
  }
}

function log2Exact(n: number): number {
  const l = Math.log2(n);
  if (!Number.isInteger(l)) throw new Error(`length ${n} is not a power of two`);
  return l;
}

function transform(a: Uint32Array, inverse: boolean): void {
  const n = a.length;
  const log = log2Exact(n);
  if (n === 1) return;
  bitReverse(a);
  const tw = twiddles(log, inverse);
  for (let len = 2, step = n >> 1; len <= n; len <<= 1, step >>= 1) {
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const u = a[i + j];
        const w = tw[k];
        // inline mul(a[i+j+half], w)
        const b = a[i + j + half];
        let v = b;
        if (w !== 1) {
          v = (Math.imul(b, w) - Math.imul(Math.round(b * w * INV_P), P)) | 0;
          if (v < 0) v += P;
        }
        const s = u + v;
        a[i + j] = s >= P ? s - P : s;
        const d = u - v;
        a[i + j + half] = d < 0 ? d + P : d;
      }
    }
  }
}

/** In place: coefficients → evaluations on ⟨ω⟩. */
export function ntt(a: Uint32Array): Uint32Array {
  transform(a, false);
  return a;
}

/** In place: evaluations on ⟨ω⟩ → coefficients. */
export function intt(a: Uint32Array): Uint32Array {
  transform(a, true);
  const nInv = inv(a.length);
  for (let i = 0; i < a.length; i++) a[i] = mul(a[i], nInv);
  return a;
}

/** Evaluate `coeffs` (length ≤ 2^log) on shift·⟨ω_{2^log}⟩. Returns a new array. */
export function cosetEvaluate(coeffs: Uint32Array, log: number, shift: number): Uint32Array {
  const n = 1 << log;
  if (coeffs.length > n) throw new Error("polynomial longer than the domain");
  const out = new Uint32Array(n);
  let s = 1;
  for (let i = 0; i < coeffs.length; i++) {
    out[i] = mul(coeffs[i], s);
    s = mul(s, shift);
  }
  return ntt(out);
}

/** Interpolate evaluations on shift·⟨ω⟩ back to coefficients (in x, not in the shifted variable). */
export function cosetInterpolate(evals: Uint32Array, shift: number): Uint32Array {
  const c = intt(Uint32Array.from(evals));
  const sInv = inv(shift);
  let s = 1;
  for (let i = 0; i < c.length; i++) {
    c[i] = mul(c[i], s);
    s = mul(s, sInv);
  }
  return c;
}

/** Horner evaluation of base-field coefficients at a base-field point. */
export function evalPoly(coeffs: ArrayLike<number>, x: number): number {
  let r = 0;
  for (let i = coeffs.length - 1; i >= 0; i--) r = add(mul(r, x), coeffs[i]);
  return r;
}
