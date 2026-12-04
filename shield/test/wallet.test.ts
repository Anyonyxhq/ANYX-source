import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { commitment, randomDigest, type Note } from "../src/spend/note.js";
import { digestHex } from "../src/spend/pool.js";
import { shieldKeysFromMaster, encodeShieldAddress, decodeShieldAddress } from "../src/wallet/keys.js";
import { sealNote, openNote, MEMO_BYTES } from "../src/wallet/memo.js";
import { ShieldScanner, type OwnedNote } from "../src/wallet/scanner.js";
import { selectNotes } from "../src/wallet/send.js";

const ctx = { chainId: 99901n, pool: "0x5EA1ED0000000000000000000000000000000001" };
const master = () => new Uint8Array(randomBytes(64));
const addr = (k: ReturnType<typeof shieldKeysFromMaster>) => ({ pk: k.pk, encapsulation: k.encapsulation });
const noteFor = (k: ReturnType<typeof shieldKeysFromMaster>, value: bigint): Note => ({ pk: k.pk, rho: randomDigest(), value, token: 0 });

test("shield keys are deterministic per master secret and independent across masters", () => {
  const m = master();
  const a = shieldKeysFromMaster(m);
  const b = shieldKeysFromMaster(m);
  assert.deepEqual(a.sk, b.sk);
  assert.deepEqual(a.encapsulation, b.encapsulation);
  const c = shieldKeysFromMaster(master());
  assert.notDeepEqual(a.sk, c.sk);
  assert.equal(a.encapsulation.length, 1184);
  assert.equal(a.viewing.length, 2400);
});

test("shielded address round-trips and rejects typos", () => {
  const k = shieldKeysFromMaster(master());
  const s = encodeShieldAddress(addr(k));
  assert.match(s, /^anyxs1[A-Za-z0-9_-]+$/);
  const back = decodeShieldAddress(s);
  assert.deepEqual(back.pk, k.pk);
  assert.deepEqual(back.encapsulation, k.encapsulation);
  const i = 40;
  const typo = s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
  assert.throws(() => decodeShieldAddress(typo), /checksum/);
  assert.throws(() => decodeShieldAddress(s.slice(0, -4)), /length/);
  assert.throws(() => decodeShieldAddress("0x1234"), /not a shielded address/);
});

test("a memo opens only for its owner, next to its own commitment, on its own pool", async () => {
  const alice = shieldKeysFromMaster(master());
  const bob = shieldKeysFromMaster(master());
  const n = noteFor(bob, 4_000_000_000n);
  const cm = commitment(n);
  const memo = await sealNote(addr(bob), n, ctx);
  assert.equal(memo.length, MEMO_BYTES);
  assert.deepEqual(await openNote(bob, memo, cm, ctx), n);
  assert.equal(await openNote(alice, memo, cm, ctx), undefined, "someone else's memo");
  assert.equal(await openNote(bob, memo, commitment(noteFor(bob, 1n)), ctx), undefined, "moved next to another commitment");
  assert.equal(await openNote(bob, memo, cm, { ...ctx, chainId: 1n }), undefined, "another chain");
  const flipped = memo.slice();
  flipped[MEMO_BYTES - 1] ^= 1;
  assert.equal(await openNote(bob, flipped, cm, ctx), undefined, "tampered memo");
  await assert.rejects(sealNote(addr(alice), n, ctx), /not owned/);
});

test("the scanner finds its notes, credits a repeated commitment once and tracks spends", async () => {
  const alice = shieldKeysFromMaster(master());
  const bob = shieldKeysFromMaster(master());
  const scan = new ShieldScanner(bob, ctx);
  const n1 = noteFor(bob, 5n);
  const n2 = noteFor(alice, 7n);
  const n3 = noteFor(bob, 9n);
  const ev = async (index: number, n: Note, owner: typeof bob) => ({ index, commitment: digestHex(commitment(n)), memo: await sealNote(addr(owner), n, ctx) });
  await scan.addCommitments([await ev(1, n2, alice), await ev(0, n1, bob)]); // out of order is fine
  // the same note twice (a "faerie gold" attempt) and a fresh one
  await scan.addCommitments([await ev(2, n1, bob), await ev(3, n3, bob)]);
  assert.equal(scan.size, 4);
  assert.equal(scan.notes().length, 2);
  assert.equal(scan.balance(), 14n);
  await assert.rejects(scan.addCommitments([await ev(5, n1, bob)]), /missing pool events/);
  scan.addNullifiers([scan.notes()[0].nullifier.toUpperCase().replace("0X", "0x")]);
  assert.equal(scan.balance(), 9n);
  assert.ok(scan.inSync(digestHex(scan.tree.root)));
});

test("note selection: smallest single note that covers, else the two largest", () => {
  const o = (value: bigint, index: number) => ({ index, value }) as unknown as OwnedNote;
  const mk = (vals: bigint[]) => vals.map((v, i) => ({ ...o(v, i), note: { value: v } }) as unknown as OwnedNote);
  const notes = mk([10n, 3n, 6n, 1n]);
  assert.deepEqual(selectNotes(notes, 5n).map((x) => x.note.value), [6n]);
  assert.deepEqual(selectNotes(notes, 12n).map((x) => x.note.value), [10n, 6n]);
  assert.throws(() => selectNotes(notes, 18n), /merge/);
  assert.throws(() => selectNotes(notes, 21n), /not enough/);
});
