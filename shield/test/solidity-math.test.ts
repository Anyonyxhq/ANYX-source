import { test } from "node:test";
import assert from "node:assert/strict";
import { P, W, mul, add, sub, inv, pow, rootOfUnity, add4, sub4, mul4, scale4, inv4, eq4, type Fp4 } from "../src/field.js";
import { foldCoset } from "../src/stark/stark.js";

/**
 * The generated Solidity verifier computes two things differently from the TypeScript reference, for gas.
 * These tests pin the two formulations to each other.
 */

const rnd = (): number => Math.floor(Math.random() * P);
const rnd4 = (): Fp4 => [rnd(), rnd(), rnd(), rnd()];

/** Solidity's inverse: through the norm to Fp[y]/(y² − W), y = x². */
function invNorm(a: Fp4): Fp4 {
  const [a0, a1, a2, a3] = a;
  const c0 = sub(add(mul(a0, a0), mul(W, mul(a2, a2))), mul(2 * W, mul(a1, a3)));
  const c1 = sub(mul(2, mul(a0, a2)), add(mul(a1, a1), mul(W, mul(a3, a3))));
  const d = inv(sub(mul(c0, c0), mul(W, mul(c1, c1))));
  const e0 = mul(c0, d);
  const e2 = mul(sub(0, c1), d);
  return [
    add(mul(a0, e0), mul(W, mul(a2, e2))),
    sub(0, add(mul(a1, e0), mul(W, mul(a3, e2)))),
    add(mul(a0, e2), mul(a2, e0)),
    sub(0, add(mul(a1, e2), mul(a3, e0))),
  ];
}

/** Solidity's fold: three radix-2 folds with β, β², β⁴, unnormalized, then ÷ 8. */
function fold8(v: Fp4[], xinv: number, beta: Fp4): Fp4 {
  const zi = (j: number) => inv(pow(rootOfUnity(3), j));
  const f2 = (a: Fp4, b: Fp4, s: number, bt: Fp4): Fp4 => add4(add4(a, b), mul4(bt, scale4(s, sub4(a, b))));
  const g = [0, 1, 2, 3].map((j) => f2(v[j], v[j + 4], mul(xinv, zi(j)), beta));
  const x2 = mul(xinv, xinv);
  const b2 = mul4(beta, beta);
  const h0 = f2(g[0], g[2], x2, b2);
  const h1 = f2(g[1], g[3], mul(x2, zi(2)), b2);
  return scale4(inv(8), f2(h0, h1, mul(x2, x2), mul4(b2, b2)));
}

test("norm-based Fp4 inverse equals the Frobenius-based one", () => {
  for (let i = 0; i < 500; i++) {
    const a = i === 0 ? ([0, 1, 0, 0] as Fp4) : i === 1 ? ([5, 0, 0, 0] as Fp4) : rnd4();
    assert.ok(eq4(invNorm(a), inv4(a)));
  }
});

test("three radix-2 folds equal the arity-8 fold, for arbitrary (even non-low-degree) leaves", () => {
  for (let i = 0; i < 300; i++) {
    const v = Array.from({ length: 8 }, rnd4);
    const x = rnd() || 1;
    const beta = rnd4();
    assert.ok(eq4(fold8(v, inv(x), beta), foldCoset(v, inv(x), beta)));
  }
});
