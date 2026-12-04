import { test } from "node:test";
import assert from "node:assert/strict";
import { P, add, mul } from "../src/field.js";
import { t, tn, f, pub, c, minus, times, plus, power } from "../src/stark/expr.js";
import type { Air, StarkParams } from "../src/stark/air.js";
import { setup, prove, verify, verifierKey, VerifyError, type Proof } from "../src/stark/stark.js";

/**
 * Toy AIR: Fibonacci with a degree-7 twist, to exercise every part of the protocol.
 *   a' = b,  b' = a + b + s·a^7   on rows 0..N−2 (selector s, fixed col 0)
 *   a = 1, b = 1 on row 0 (fixed col 1), b = pub0 on row N−1 (fixed col 2)
 */
function toyAir(logN: number): Air {
  const N = 1 << logN;
  return {
    id: "toy-fib7",
    logN,
    numTrace: 2,
    numFixed: 3,
    numPublic: 1,
    constraints: [
      times(f(0), minus(tn(0), t(1))),
      times(f(0), minus(tn(1), plus(plus(t(0), t(1)), times(f(0), power(t(0), 7))))),
      times(f(1), minus(t(0), c(1))),
      times(f(1), minus(t(1), c(1))),
      times(f(2), minus(t(1), pub(0))),
    ],
    fixedColumns() {
      const s = new Uint32Array(N).fill(1);
      s[N - 1] = 0;
      const first = new Uint32Array(N);
      first[0] = 1;
      const last = new Uint32Array(N);
      last[N - 1] = 1;
      return [s, first, last];
    },
  };
}

function toyTrace(logN: number): { trace: Uint32Array[]; out: number } {
  const N = 1 << logN;
  const a = new Uint32Array(N);
  const b = new Uint32Array(N);
  a[0] = 1;
  b[0] = 1;
  for (let i = 0; i < N - 1; i++) {
    a[i + 1] = b[i];
    let a7 = a[i];
    for (let k = 0; k < 6; k++) a7 = mul(a7, a[i]);
    b[i + 1] = add(add(a[i], b[i]), a7);
  }
  return { trace: [a, b], out: b[N - 1] };
}

const FAST: StarkParams = { logBlowup: 4, numQueries: 27, grindingBits: 8, friLogArity: 3, friFinalDegree: 8 };

for (const logN of [3, 6, 10]) {
  test(`toy AIR proves and verifies (N = 2^${logN})`, () => {
    const s = setup(toyAir(logN), FAST);
    const { trace, out } = toyTrace(logN);
    const proof = prove(s, trace, [out]);
    assert.equal(verify(verifierKey(s), proof, [out]), true);
  });
}

test("wrong public input is rejected", () => {
  const s = setup(toyAir(6), FAST);
  const { trace, out } = toyTrace(6);
  assert.throws(() => prove(s, trace, [(out + 1) % P]), /constraint 4 fails/);
  const proof = prove(s, trace, [out]);
  assert.throws(() => verify(verifierKey(s), proof, [(out + 1) % P]), VerifyError);
});

test("extra statement data is bound", () => {
  const s = setup(toyAir(6), FAST);
  const { trace, out } = toyTrace(6);
  const extra = new Uint8Array(32).fill(7);
  const proof = prove(s, trace, [out], { extra });
  assert.equal(verify(verifierKey(s), proof, [out], extra), true);
  assert.throws(() => verify(verifierKey(s), proof, [out], new Uint8Array(32)), VerifyError);
});

test("a cheating prover with a bad trace cannot get past the composition check", () => {
  const s = setup(toyAir(6), FAST);
  const { trace, out } = toyTrace(6);
  trace[1][10] = (trace[1][10] + 1) % P; // break a transition
  assert.throws(() => prove(s, trace, [out], { check: false }), /composition degree too high/);
});

test("tampering with any part of the proof is rejected", () => {
  const s = setup(toyAir(6), FAST);
  const vk = verifierKey(s);
  const { trace, out } = toyTrace(6);
  const good = prove(s, trace, [out]);
  const mutations: [string, (p: Proof) => void][] = [
    ["traceZ", (p) => (p.traceZ[0] = [(p.traceZ[0][0] + 1) % P, p.traceZ[0][1], p.traceZ[0][2], p.traceZ[0][3]])],
    ["traceZW", (p) => (p.traceZW[1] = [p.traceZW[1][0], (p.traceZW[1][1] + 1) % P, p.traceZW[1][2], p.traceZW[1][3]])],
    ["fixedZ", (p) => (p.fixedZ[0] = [(p.fixedZ[0][0] + 1) % P, 0, 0, 0])],
    ["compZ", (p) => (p.compZ[0] = [(p.compZ[0][0] + 1) % P, p.compZ[0][1], p.compZ[0][2], p.compZ[0][3]])],
    ["final poly", (p) => (p.finalPoly[0] = [(p.finalPoly[0][0] + 1) % P, 0, 0, 0])],
    ["trace row", (p) => (p.queries[0].traceRow[0] = (p.queries[0].traceRow[0] + 1) % P)],
    ["fixed row", (p) => (p.queries[3].fixedRow[1] = (p.queries[3].fixedRow[1] + 1) % P)],
    ["comp row", (p) => (p.queries[5].compRow[0] = [(p.queries[5].compRow[0][0] + 1) % P, 0, 0, 0])],
    ["fri leaf", (p) => (p.queries[2].fri[0].leaf[3] = [1, 2, 3, 4])],
    ["fri root", (p) => (p.friRoots[0] = new Uint8Array(32))],
    ["trace root", (p) => (p.traceRoot = new Uint8Array(32))],
    ["nonce", (p) => (p.nonce = p.nonce + 1n)],
    ["first sibling", (p) => (p.siblings[0] = new Uint8Array(32))],
    ["last sibling", (p) => (p.siblings[p.siblings.length - 1] = new Uint8Array(32).fill(7))],
    ["missing sibling", (p) => p.siblings.pop()],
    ["extra sibling", (p) => p.siblings.push(new Uint8Array(32))],
  ];
  for (const [name, mutate] of mutations) {
    const p: Proof = structuredClone(good);
    mutate(p);
    assert.throws(() => verify(vk, p, [out]), VerifyError, name);
  }
});
