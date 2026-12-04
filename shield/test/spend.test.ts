import { test } from "node:test";
import assert from "node:assert/strict";
import { P, add, mul } from "../src/field.js";
import { permute, compress, INTERNAL_DIAG, WIDTH } from "../src/poseidon2.js";
import { passesSubspaceCheck } from "../scripts/search-internal-diag.js";
import {
  randomDigest,
  ownerKey,
  commitment,
  nullifier,
  NoteTree,
  splitValue,
  packDigest,
  unpackDigest,
  MAX_VALUE,
  commitInner,
  TAG_CM,
  LIMB_BITS,
  type Note,
  type Digest,
} from "../src/spend/note.js";
import {
  spendAir,
  buildSpendTrace,
  publicInputs,
  blockPlan,
  BLOCK,
  NUM_TRACE,
  S,
  ALO,
  RBL,
  RAL,
  BLO,
  CY,
  ASGN,
  MB2,
  S2,
  S3,
  PUB_ROOT_NEW,
  PUB_IDX,
  writeTreeUpdate,
  type InputWitness,
} from "../src/spend/air.js";
import { setup, prove, verify, verifierKey, checkTrace, VerifyError } from "../src/stark/stark.js";
import type { StarkParams } from "../src/stark/air.js";

const FAST: StarkParams = { logBlowup: 4, numQueries: 27, grindingBits: 8, friLogArity: 3, friFinalDegree: 8 };
const DEPTH = 4;

test("Poseidon2: internal matrix passes the subspace-trail check; permutation is a bijection on samples", () => {
  assert.equal(INTERNAL_DIAG.length, WIDTH);
  assert.ok(passesSubspaceCheck(INTERNAL_DIAG));
  const a = permute(Array.from({ length: 16 }, (_, i) => i));
  const b = permute(Array.from({ length: 16 }, (_, i) => (i === 15 ? 16 : i)));
  assert.notDeepEqual(a, b);
  const trace: number[][] = [];
  permute(new Array(16).fill(0), trace);
  assert.equal(trace.length, 32);
  assert.ok(a.every((x) => x >= 0 && x < P));
});

test("note helpers: packing, value limbs", () => {
  const d = randomDigest();
  assert.deepEqual(unpackDigest(packDigest(d)), d);
  assert.deepEqual(splitValue(MAX_VALUE), [(1 << 28) - 1, (1 << 28) - 1]);
  assert.throws(() => splitValue(MAX_VALUE + 1n));
});

interface Wallet {
  sk: Digest;
  pk: Digest;
}
function wallet(): Wallet {
  const sk = randomDigest();
  return { sk, pk: ownerKey(sk) };
}
function note(owner: Wallet, value: bigint, token = 0): Note {
  return { pk: owner.pk, rho: randomDigest(), value, token };
}
function dummyInput(): InputWitness {
  const w = wallet();
  return { real: false, sk: w.sk, note: note(w, 0n), path: { siblings: [], bits: [] } };
}

const s = setup(spendAir(DEPTH), FAST);
const vk = verifierKey(s);

test("spend circuit: deposit, then private transfer, then withdrawal", () => {
  const tree = new NoteTree(DEPTH);
  const alice = wallet();
  const bob = wallet();

  // deposit 5,000,000,000 units (5 HYPE) into two notes for Alice
  const d1 = note(alice, 3_000_000_000n);
  const d2 = note(alice, 2_000_000_000n);
  let w = buildSpendTrace(DEPTH, [dummyInput(), dummyInput()], [{ note: d1 }, { note: d2 }], 5_000_000_000n, 0n, tree.root, tree.insertion(), 0);
  let pubs = publicInputs(w.statement);
  assert.equal(verify(vk, prove(s, w.trace, pubs), pubs), true);
  const i1 = tree.insertPair(commitment(d1), commitment(d2));
  const i2 = i1 + 1;
  assert.deepEqual(w.statement.rootNew, tree.root, "the proof carries the pool's next root");

  // Alice pays Bob 4.5 HYPE privately, keeps 0.5 as change
  const toBob = note(bob, 4_500_000_000n);
  const change = note(alice, 500_000_000n);
  const ins: [InputWitness, InputWitness] = [
    { real: true, sk: alice.sk, note: d1, path: tree.path(i1) },
    { real: true, sk: alice.sk, note: d2, path: tree.path(i2) },
  ];
  w = buildSpendTrace(DEPTH, ins, [{ note: toBob }, { note: change }], 0n, 0n, tree.root, tree.insertion(), 0);
  pubs = publicInputs(w.statement);
  const proof = prove(s, w.trace, pubs);
  assert.equal(verify(vk, proof, pubs), true);
  assert.deepEqual(w.statement.nf[0], nullifier(commitment(d1), alice.sk));
  const j1 = tree.insertPair(commitment(toBob), commitment(change));
  assert.deepEqual(w.statement.rootNew, tree.root);
  assert.equal(w.statement.idx, 2);

  // Bob withdraws 4.4 HYPE (0.1 to a relayer as fee: both are part of pout), keeps nothing
  w = buildSpendTrace(
    DEPTH,
    [{ real: true, sk: bob.sk, note: toBob, path: tree.path(j1) }, dummyInput()],
    [{ note: note(bob, 0n) }, { note: note(bob, 0n) }],
    0n,
    4_500_000_000n,
    tree.root,
    tree.insertion(),
    0,
  );
  pubs = publicInputs(w.statement);
  assert.equal(verify(vk, prove(s, w.trace, pubs), pubs), true);
});

test("spend circuit: large values carry between limbs", () => {
  const tree = new NoteTree(DEPTH);
  const a = wallet();
  const big = (1n << 55n) + 12345n;
  const n1 = note(a, big);
  const n2 = note(a, MAX_VALUE - big);
  const w = buildSpendTrace(DEPTH, [dummyInput(), dummyInput()], [{ note: n1 }, { note: n2 }], MAX_VALUE, 0n, tree.root, tree.insertion(), 0);
  const pubs = publicInputs(w.statement);
  assert.equal(verify(vk, prove(s, w.trace, pubs), pubs), true);
});

// ---------------------------------------------------------------------------------------------------------
// Soundness checks: a cheating witness must violate a constraint.

function fundedTree() {
  const tree = new NoteTree(DEPTH);
  const a = wallet();
  const n = note(a, 1_000n);
  const idx = tree.insertPair(commitment(n), randomDigest());
  return { tree, a, n, idx };
}

test("cannot spend a note that is not in the tree", () => {
  const { tree, a } = fundedTree();
  const fake = note(a, 1_000n);
  assert.throws(
    () =>
      buildSpendTrace(DEPTH, [{ real: true, sk: a.sk, note: fake, path: tree.path(0) }, dummyInput()], [{ note: note(a, 1_000n) }, { note: note(a, 0n) }], 0n, 0n, tree.root, tree.insertion(), 0),
    /Merkle path/,
  );
});

test("cannot spend someone else's note", () => {
  const { tree, n, idx } = fundedTree();
  const mallory = wallet();
  assert.throws(
    () =>
      buildSpendTrace(DEPTH, [{ real: true, sk: mallory.sk, note: n, path: tree.path(idx) }, dummyInput()], [{ note: note(mallory, 1_000n) }, { note: note(mallory, 0n) }], 0n, 0n, tree.root, tree.insertion(), 0),
    /does not own/,
  );
});

test("forged traces are caught by the constraints", () => {
  const { tree, a, n, idx } = fundedTree();
  const air = spendAir(DEPTH);
  const fixed = air.fixedColumns();
  const good = buildSpendTrace(DEPTH, [{ real: true, sk: a.sk, note: n, path: tree.path(idx) }, dummyInput()], [{ note: note(a, 400n) }, { note: note(a, 600n) }], 0n, 0n, tree.root, tree.insertion(), 0);
  const pubs = publicInputs(good.statement);
  checkTrace(air, good.trace, fixed, pubs); // sanity

  const tamper = (fn: (T: Uint32Array[], p: number[]) => void): void => {
    const T = good.trace.map((col) => Uint32Array.from(col));
    const p = pubs.slice();
    fn(T, p);
    assert.throws(() => checkTrace(air, T, fixed, p), /constraint \d+ fails/);
  };
  // 1. inflate: claim a larger output value in the public commitment's place
  tamper((_T, p) => (p[24] = (p[24] + 1) % P));
  // 2. claim a smaller withdrawal than the balance requires (or a larger one)
  tamper((_T, p) => (p[42] = 1));
  // 3. change an output amount register without redoing the hash
  tamper((T) => {
    for (let r = 0; r < T[ALO].length; r++) if (T[RAL][r] !== 0) T[ALO][r] = (T[ALO][r] + 1) % P;
  });
  // 4. a non-boolean range bit
  tamper((T) => {
    const r = T[RBL].findIndex((x) => x === 1);
    T[RBL][r] = 2;
  });
  // 5. a wrong carry
  tamper((T) => (T[CY][T[CY].length - 1] = 1));
  // 6. a broken running balance
  tamper((T) => (T[BLO][100] = (T[BLO][100] + 1) % P));
  // 7. wrong root
  tamper((_T, p) => (p[0] = (p[0] + 1) % P));
  // 8. wrong nullifier
  tamper((_T, p) => (p[8] = (p[8] + 1) % P));
  // 9. tree update: a different new root, a different index, a flipped direction bit, a swapped sibling
  tamper((_T, p) => (p[PUB_ROOT_NEW] = (p[PUB_ROOT_NEW] + 1) % P));
  tamper((_T, p) => (p[PUB_IDX] = p[PUB_IDX] + 2));
  tamper((T) => (T[MB2][BLOCK] ^= 1));
  tamper((T) => (T[S2 + 8][BLOCK] = (T[S2 + 8][BLOCK] + 1) % P));
  tamper((T) => (T[S3 + 3][0] = 7));
  assert.equal(good.trace.length, NUM_TRACE);
});

test("value cannot be created through the modulus: only the range check stands in the way", () => {
  // The attack: spend a 1,000 note into outputs of 1,000 + δ and "−δ" (low limb p − δ). Modulo p the books
  // balance, every hash is honest, every public input matches. Without the 28-bit range check this trace
  // would satisfy the AIR and mint δ out of nothing.
  const delta = 5_000_000;
  const { tree, a, n, idx } = fundedTree();
  const air = spendAir(DEPTH);
  const fixed = air.fixedColumns();
  const o1 = note(a, 1_000n);
  const o2 = note(a, 0n);
  const w = buildSpendTrace(DEPTH, [{ real: true, sk: a.sk, note: n, path: tree.path(idx) }, dummyInput()], [{ note: o1 }, { note: o2 }], 0n, 0n, tree.root, tree.insertion(), 0);
  const T = w.trace.map((col) => Uint32Array.from(col));
  const st = structuredClone(w.statement);

  const blocks = blockPlan(DEPTH);
  const forged: [Note, number][] = [
    [o1, 1_000 + delta],
    [o2, P - delta],
  ];
  forged.forEach(([o, lo], k) => {
    const region = 2 + k;
    const bt = blocks.findIndex((b) => b.kind === "out_t" && b.region === region);
    const bc = blocks.findIndex((b) => b.kind === "out_cm" && b.region === region);
    assert.equal(bc, bt + 1);
    const states: number[][] = [];
    permute([...commitInner(o.pk, o.rho), lo, 0, 0, TAG_CM, 0, 0, 0, 0], states);
    for (let r = 0; r < BLOCK; r++) for (let i = 0; i < 16; i++) T[S + i][bc * BLOCK + r] = states[r][i];
    st.out[k] = states[BLOCK - 1].slice(0, 8);
    for (let r = bt * BLOCK; r < (bc + 1) * BLOCK; r++) T[ALO][r] = lo;
    // the best a cheater can do with 28 bits: the low 28 bits of the limb
    const first = bt * BLOCK;
    let acc = 0;
    for (let r = 0; r < LIMB_BITS; r++) {
      const bit = (lo >>> (LIMB_BITS - 1 - r)) & 1;
      T[RAL][first + r] = acc;
      T[RBL][first + r] = bit;
      acc = 2 * acc + bit;
    }
    T[RAL][first + LIMB_BITS] = acc;
  });
  // the forger also redoes the tree update for the forged outputs, honestly
  st.rootNew = writeTreeUpdate(T, DEPTH, st.out[0], st.out[1], tree.insertion(), tree.root);
  const N = T[ALO].length;
  for (let r = 0; r < N - 1; r++) T[BLO][r + 1] = add(T[BLO][r], mul(fixed[ASGN][r], T[ALO][r]));
  assert.equal(T[BLO][N - 1], 0, "the forged books balance modulo p");
  assert.equal(T[CY][N - 1], 0);
  const pubs = publicInputs(st);

  const nC = air.constraints.length;
  const withoutRange: typeof air = { ...air, constraints: air.constraints.slice(0, nC - 8) };
  checkTrace(withoutRange, T, fixed, pubs); // the forgery is otherwise perfect
  assert.throws(
    () => checkTrace(air, T, fixed, pubs),
    (e: Error) => {
      const m = /constraint (\d+) fails/.exec(e.message);
      return m !== null && Number(m[1]) >= nC - 8;
    },
  );
  assert.throws(() => prove(s, T, pubs, { check: false }), /composition degree too high/);
});

test("tree update: outputs land in the next free pair, never over an existing note", () => {
  const tree = new NoteTree(DEPTH);
  const a = wallet();
  // fill a few pairs, then insert at index 6 and compare with the reference tree
  for (let k = 0; k < 3; k++) tree.insertPair(randomDigest(), randomDigest());
  const o1 = note(a, 10n);
  const o2 = note(a, 0n);
  const w = buildSpendTrace(DEPTH, [dummyInput(), dummyInput()], [{ note: o1 }, { note: o2 }], 10n, 0n, tree.root, tree.insertion(), 0);
  assert.equal(w.statement.idx, 6);
  const before = tree.root;
  tree.insertPair(commitment(o1), commitment(o2));
  assert.deepEqual(w.statement.rootNew, tree.root);
  assert.notDeepEqual(w.statement.rootNew, before);
  // overwriting an occupied pair (index 2) cannot be witnessed: the old path does not reach the root
  const occupied = { index: 2, siblings: tree.path(2).siblings.slice(1) };
  assert.throws(
    () => buildSpendTrace(DEPTH, [dummyInput(), dummyInput()], [{ note: o1 }, { note: o2 }], 10n, 0n, tree.root, occupied, 0),
    /not empty under the root/,
  );
  // a stale insertion (from before the last transaction) does not match the current root either
  const stale = new NoteTree(DEPTH);
  for (let k = 0; k < 3; k++) stale.insertPair(randomDigest(), randomDigest());
  assert.throws(
    () => buildSpendTrace(DEPTH, [dummyInput(), dummyInput()], [{ note: o1 }, { note: o2 }], 10n, 0n, tree.root, stale.insertion(), 0),
    /not empty under the root/,
  );
  // the last pair of the tree is still usable, and a full tree refuses
  const small = new NoteTree(DEPTH);
  for (let k = 0; k < 2 ** (DEPTH - 1) - 1; k++) small.insertPair(randomDigest(), randomDigest());
  const last = buildSpendTrace(DEPTH, [dummyInput(), dummyInput()], [{ note: o1 }, { note: o2 }], 10n, 0n, small.root, small.insertion(), 0);
  assert.equal(last.statement.idx, 2 ** DEPTH - 2);
  const lp = publicInputs(last.statement);
  assert.equal(verify(vk, prove(s, last.trace, lp), lp), true);
  small.insertPair(commitment(o1), commitment(o2));
  assert.throws(() => small.insertion(), /tree full/);
});

test("proof is bound to its public inputs and extra data", () => {
  const { tree, a, n, idx } = fundedTree();
  const w = buildSpendTrace(DEPTH, [{ real: true, sk: a.sk, note: n, path: tree.path(idx) }, dummyInput()], [{ note: note(a, 0n) }, { note: note(a, 0n) }], 0n, 1_000n, tree.root, tree.insertion(), 0);
  const pubs = publicInputs(w.statement);
  const extra = new Uint8Array(32).fill(9);
  const proof = prove(s, w.trace, pubs, { extra });
  assert.equal(verify(vk, proof, pubs, extra), true);
  const other = pubs.slice();
  other[42] = 999; // different withdrawal amount
  assert.throws(() => verify(vk, proof, other, extra), VerifyError);
  assert.throws(() => verify(vk, proof, pubs, new Uint8Array(32)), VerifyError);
  assert.equal(compress(new Array(16).fill(0)).length, 8);
});
