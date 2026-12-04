import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { generateTree, rootOf, signBody, verify, accountSignature, exportLeaves, importLeaves, toHex } from "../src/qwots.js";
import { deriveCanary, CANARY_ADDRESS } from "../src/canary.js";
import { newMnemonic, masterFromMnemonic, isValidMnemonic } from "../src/seed.js";
import { kemKeysFromMaster, seal, open } from "../src/mlkem.js";

const enc = new TextEncoder();

test("QWOTS sign/verify roundtrip, all leaves of a small tree", () => {
  const t = generateTree(keccak_256(enc.encode("t")), 0, 3);
  for (let leaf = 0; leaf < 8; leaf++) {
    const m = keccak_256(enc.encode("m" + leaf));
    const body = signBody(t, leaf, m);
    assert.ok(verify(t.pubSeed, rootOf(t), leaf, m, body));
    assert.ok(!verify(t.pubSeed, rootOf(t), leaf, keccak_256(m), body));
  }
});

test("account signature layout: kind ‖ leaf ‖ 2144 sig bytes ‖ path", () => {
  const t = generateTree(keccak_256(enc.encode("t")), 0, 4);
  const sig = accountSignature(t, 9, keccak_256(enc.encode("x")));
  assert.equal(sig.length, 1 + 4 + 2144 + 4 * 32);
  assert.equal(sig[0], 0);
  assert.equal(sig[4], 9);
});

test("tree cache roundtrip gives the same root", () => {
  const master = keccak_256(enc.encode("cache"));
  const t = generateTree(master, 2, 4);
  const t2 = generateTree(master, 2, 4, { leaves: importLeaves(exportLeaves(t)) });
  assert.equal(toHex(rootOf(t)), toHex(rootOf(t2)));
});

test("canary derivation matches the on-chain QuantumCanary", () => {
  const c = deriveCanary();
  assert.equal(c.address.toLowerCase(), CANARY_ADDRESS.toLowerCase());
  assert.equal(c.counter, 1);
});

test("24-word phrase → master is deterministic", () => {
  const m = newMnemonic();
  assert.equal(m.split(" ").length, 24);
  assert.ok(isValidMnemonic(m));
  assert.equal(toHex(masterFromMnemonic(m)), toHex(masterFromMnemonic(m)));
  assert.throws(() => masterFromMnemonic("not a valid phrase"));
});

test("ML-KEM-768 sealed message roundtrip", async () => {
  const keys = kemKeysFromMaster(keccak_256(enc.encode("bob")));
  assert.equal(keys.publicKey.length, 1184);
  const aad = enc.encode("from|to");
  const { kemCiphertext, payload } = await seal(keys.publicKey, enc.encode("OTC: 1M tokens @ 0.01"), aad);
  assert.equal(kemCiphertext.length, 1088);
  const pt = await open(keys.secretKey, kemCiphertext, payload, aad);
  assert.equal(new TextDecoder().decode(pt), "OTC: 1M tokens @ 0.01");
  await assert.rejects(open(keys.secretKey, kemCiphertext, payload, enc.encode("tampered")));
});
