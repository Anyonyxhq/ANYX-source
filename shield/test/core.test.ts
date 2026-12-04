import { test } from "node:test";
import assert from "node:assert/strict";
import {
  P,
  GENERATOR,
  W,
  mul,
  pow,
  inv,
  add4,
  mul4,
  inv4,
  frobenius4,
  pow4,
  eq4,
  ONE4,
  rootOfUnity,
  type Fp4,
} from "../src/field.js";
import { ntt, intt, cosetEvaluate, cosetInterpolate, evalPoly } from "../src/ntt.js";
import { MerkleTree, verifyPath, multiOpen, multiVerify, keccak, encodeU32s, Transcript, leadingZeroBits } from "../src/hash.js";
import { isIrreducible } from "../src/polyfp.js";

function rnd(): number {
  return Math.floor(Math.random() * P);
}

test("BabyBear: generator, two-adicity, inverses", () => {
  for (const q of [2, 3, 5]) assert.notEqual(pow(GENERATOR, (P - 1) / q), 1, `31 has order dividing (p−1)/${q}`);
  const w = rootOfUnity(27);
  assert.equal(pow(w, 2 ** 27), 1);
  assert.notEqual(pow(w, 2 ** 26), 1);
  for (let i = 0; i < 200; i++) {
    const a = rnd() || 1;
    assert.equal(mul(a, inv(a)), 1);
    const b = rnd();
    assert.equal(mul(a, b), Number((BigInt(a) * BigInt(b)) % BigInt(P)));
  }
});

test("BabyBear mul is exact: edge values and 10^6 random pairs against BigInt", () => {
  const Pn = BigInt(P);
  const edges = [0, 1, 2, 3, 65535, 65536, 65537, 2 ** 27, 2 ** 30, 2 ** 31 - 1 - 2 ** 27, P - 3, P - 2, P - 1, (P - 1) / 2, (P + 1) / 2];
  for (const a of edges) for (const b of edges) assert.equal(mul(a, b), Number((BigInt(a) * BigInt(b)) % Pn), `${a}·${b}`);
  for (let i = 0; i < 1_000_000; i++) {
    const a = rnd();
    const b = i & 1 ? rnd() : P - 1 - (rnd() & 0xffff);
    if (mul(a, b) !== Number((BigInt(a) * BigInt(b)) % Pn)) assert.fail(`${a}·${b}`);
  }
});

test("Fp4: x^4 − 11 irreducible, field axioms, Frobenius, inverse", () => {
  assert.equal(pow(W, (P - 1) / 2), P - 1, "W must be a non-square");
  assert.ok(isIrreducible([P - W, 0, 0, 0, 1], [2]));
  for (let i = 0; i < 50; i++) {
    const a: Fp4 = [rnd(), rnd(), rnd(), rnd()];
    const b: Fp4 = [rnd(), rnd(), rnd(), rnd()];
    const c: Fp4 = [rnd(), rnd(), rnd(), rnd()];
    assert.ok(eq4(mul4(a, add4(b, c)), add4(mul4(a, b), mul4(a, c))));
    assert.ok(eq4(mul4(a, inv4(a)), ONE4));
    assert.ok(eq4(frobenius4(a, 1), pow4(a, P)));
  }
});

test("NTT round trip and coset evaluation", () => {
  for (const log of [0, 1, 3, 8, 12]) {
    const n = 1 << log;
    const coeffs = Uint32Array.from({ length: n }, rnd);
    const ev = ntt(Uint32Array.from(coeffs));
    const w = rootOfUnity(log);
    for (const i of [0, 1, n - 1]) if (i < n) assert.equal(ev[i], evalPoly(coeffs, pow(w, i)));
    assert.deepEqual(intt(ev), coeffs);
    const big = cosetEvaluate(coeffs, log + 2, GENERATOR);
    const wb = rootOfUnity(log + 2);
    assert.equal(big[5 % big.length], evalPoly(coeffs, mul(GENERATOR, pow(wb, 5 % big.length))));
    const back = cosetInterpolate(big, GENERATOR);
    assert.deepEqual(back.slice(0, n), coeffs);
    assert.ok(back.slice(n).every((x) => x === 0));
  }
});

test("Merkle paths and transcript", () => {
  const leaves = Array.from({ length: 16 }, (_, i) => keccak(encodeU32s([i])));
  const t = new MerkleTree(leaves);
  for (let i = 0; i < 16; i++) assert.ok(verifyPath(t.root, leaves[i], i, t.path(i)));
  assert.ok(!verifyPath(t.root, leaves[1], 0, t.path(0)));
  const a = new Transcript(new Uint8Array([1]));
  const b = new Transcript(new Uint8Array([1]));
  assert.deepEqual(a.sampleFp4(), b.sampleFp4());
  const n = a.grind(8);
  assert.ok(b.checkGrind(8, n));
  assert.deepEqual(a.sampleIndices(10, 12), b.sampleIndices(10, 12));
  assert.equal(leadingZeroBits(new Uint8Array([0, 0x10])), 11);
});

test("Merkle multiproof: repeats, any order, exact stream use", () => {
  const depth = 8;
  const leaves = Array.from({ length: 1 << depth }, (_, i) => keccak(encodeU32s([i, 7])));
  const t = new MerkleTree(leaves);
  let seed = 1;
  const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  for (let round = 0; round < 40; round++) {
    const idx = Array.from({ length: 1 + rnd(40) }, () => rnd(1 << depth));
    if (round % 5 === 0) idx.push(idx[0], idx[0] ^ 1); // repeats and a sibling pair
    const open = idx.map((i) => ({ index: i, hash: leaves[i] }));
    const stream = multiOpen(t, idx);
    assert.ok(stream.length <= idx.length * depth);
    assert.equal(multiVerify(t.root, depth, open, stream, 0), stream.length);
    // with a prefix, the position moves by exactly the stream used
    assert.equal(multiVerify(t.root, depth, open, [new Uint8Array(32), ...stream], 1), stream.length + 1);
    if (stream.length) {
      const bad = stream.slice();
      bad[rnd(bad.length)] = new Uint8Array(32);
      assert.equal(multiVerify(t.root, depth, open, bad, 0), -1, "a wrong sibling");
      assert.equal(multiVerify(t.root, depth, open, stream.slice(0, -1), 0), -1, "a missing sibling");
    }
    const wrongLeaf = open.map((o, k) => (k === 0 ? { index: o.index, hash: leaves[(o.index + 1) % leaves.length] } : o));
    assert.equal(multiVerify(t.root, depth, wrongLeaf, stream, 0), -1, "a wrong leaf");
  }
  // the same index opened twice with different data
  const s2 = multiOpen(t, [3, 3]);
  assert.equal(multiVerify(t.root, depth, [{ index: 3, hash: leaves[3] }, { index: 3, hash: leaves[4] }], s2, 0), -1);
  // an index outside the tree
  assert.equal(multiVerify(t.root, depth, [{ index: 1 << depth, hash: leaves[0] }], multiOpen(t, [0]), 0), -1);
  // all leaves opened: no siblings at all
  assert.equal(multiOpen(t, leaves.map((_, i) => i)).length, 0);
});
