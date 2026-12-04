import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { commitment, randomDigest, type Note } from "../src/spend/note.js";
import { P } from "../src/field.js";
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

test("a memo with a non-canonical token is not credited, though it hashes to the same commitment", async () => {
  const bob = shieldKeysFromMaster(master());
  const real: Note = noteFor(bob, 5_000_000_000n);
  const alias: Note = { ...real, token: P }; // token ≡ 0 mod p: same commitment, unspendable by the circuit
  assert.deepEqual(commitment(alias), commitment(real));
  const memo = await sealNote(addr(bob), alias, ctx);
  assert.equal(await openNote(bob, memo, commitment(real), ctx), undefined);
});

test("a relayer cannot make the wallet pay twice or prove forever with false 'stale' answers", async () => {
  const { createServer } = await import("node:http");
  const relayerAddr = "0x000000000000000000000000000000000000FEE0";
  let posts = 0;
  const server = createServer((req, res) => {
    if (req.url === "/v1/shield/quote") return res.end(JSON.stringify({ pool: ctx.pool, relayer: relayerAddr, fee: "1000000000" }));
    posts++;
    req.resume();
    res.writeHead(409).end(JSON.stringify({ error: "stale", stale: true }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const nf = "0x" + "11".repeat(32);
  const fakeTx = (root: string) => ({ root, nullifiers: [nf, "0x" + "22".repeat(32)], commitments: ["0x" + "33".repeat(32), "0x" + "44".repeat(32)], newRoot: root, deposit: 0n, withdrawal: 0n, recipient: relayerAddr, relayer: relayerAddr, fee: 10n ** 9n, memo1: "0x", memo2: "0x", proof: "0x" }) as any;
  try {
    // 1. the root never moves: the second "stale" is a lie and the wallet stops
    const still = { rootHex: () => "0x" + "aa".repeat(32), isSpent: () => false } as any;
    posts = 0;
    await assert.rejects(
      (await import("../src/wallet/relay.js")).sendViaRelayer({ url, pool: ctx.pool, scanner: still, sync: async () => {}, build: async () => fakeTx("0x" + "aa".repeat(32)), maxFee: 10n ** 18n }),
      /has not moved/,
    );
    assert.equal(posts, 1, "it did not prove again for a lying relayer");
    // 2. the relayer said "stale" but sent the first attempt anyway: its nullifier shows up spent, so stop, pay once
    let spent = false;
    const landed = { rootHex: () => "0x" + "bb".repeat(32), isSpent: (x: string) => spent && x === nf } as any;
    posts = 0;
    const r = await (await import("../src/wallet/relay.js")).sendViaRelayer({
      url,
      pool: ctx.pool,
      scanner: landed,
      sync: async () => { if (posts > 0) spent = true; },
      build: async () => fakeTx("0x" + "aa".repeat(32)),
      maxFee: 10n ** 18n,
    });
    assert.equal(r.txHash, null);
    assert.equal(posts, 1, "no second transaction was built or sent");
  } finally {
    server.close();
  }
});
