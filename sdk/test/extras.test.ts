import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { kemKeysFromMaster } from "../src/mlkem.js";
import { quantumAccountAbi, sealedOTCAbi } from "../src/abi.js";
import {
  otcCommitment,
  newOtcSalt,
  otcMakerCalls,
  otcTakerCalls,
  encodeOtcFill,
  sealOtcTerms,
  openOtcTerms,
  inheritanceInstallCalls,
  inheritanceRemoveCalls,
  encodeInheritanceConfigure,
  heirTree,
  HEIR_EPOCH_BASE,
  OTC_NATIVE,
  type OtcTerms,
} from "../src/extras.js";

const enc = new TextEncoder();
const A = (n: string) => getAddress(`0x${n.repeat(40)}`);

/** Same vector as contracts/test/SealedOTC.t.sol test_commitment_parityVector (also checked with `cast`). */
test("OTC commitment matches Solidity keccak256(abi.encode(terms, salt))", () => {
  const t: OtcTerms = {
    maker: A("1"),
    sellToken: OTC_NATIVE,
    sellAmount: 1_500_000_000_000_000_000n,
    buyToken: A("2"),
    buyAmount: 3_000_000_000n,
    taker: A("3"),
    expiry: 1_800_000_000n,
  };
  const salt = `0x${(0xabcdef).toString(16).padStart(64, "0")}` as Hex;
  assert.equal(otcCommitment(t, salt), "0x558fc94beeeca777a5a4ac0718622d088653abd12ff6ec73adbe6e9278e3ae0e");
  assert.notEqual(otcCommitment({ ...t, buyAmount: 1n }, salt), otcCommitment(t, salt));
  assert.equal(newOtcSalt().length, 66);
});

test("OTC maker/taker call builders", () => {
  const otc = A("9");
  const erc: OtcTerms = { maker: A("1"), sellToken: A("4"), sellAmount: 10n, buyToken: OTC_NATIVE, buyAmount: 7n, taker: A("3"), expiry: 2n };
  const salt = newOtcSalt();
  const mk = otcMakerCalls(otc, erc, salt);
  assert.equal(mk.length, 2, "approve + create");
  assert.equal(mk[0].target, erc.sellToken);
  const create = decodeFunctionData({ abi: sealedOTCAbi, data: mk[1].data });
  assert.equal(create.functionName, "create");
  assert.equal(create.args[3], otcCommitment(erc, salt));
  const tk = otcTakerCalls(otc, 5n, erc, salt);
  assert.equal(tk.length, 1, "HYPE ask: fill with value");
  assert.equal(tk[0].value, 7n);
  assert.equal(tk[0].data, encodeOtcFill(5n, erc, salt));
});

test("OTC terms sealed with ML-KEM-768 open only for the right parties and match the order", async () => {
  const taker = kemKeysFromMaster(keccak_256(enc.encode("taker")));
  const terms: OtcTerms = { maker: A("1"), sellToken: OTC_NATIVE, sellAmount: 10n ** 18n, buyToken: A("2"), buyAmount: 42n, taker: A("3"), expiry: 1_900_000_000n };
  const salt = newOtcSalt();
  const env = { chainId: 99901n, otc: A("9"), orderId: 7n, terms, salt };
  const sealed = await sealOtcTerms(taker.publicKey, env, terms.maker, terms.taker);
  const order = { maker: terms.maker, expiry: terms.expiry, sellToken: terms.sellToken, sellAmount: terms.sellAmount, commitment: otcCommitment(terms, salt) };
  const got = await openOtcTerms(taker.secretKey, sealed.kemCiphertext, sealed.payload, terms.maker, terms.taker, order);
  assert.deepEqual(got, env);
  // Bound to sender/recipient.
  await assert.rejects(openOtcTerms(taker.secretKey, sealed.kemCiphertext, sealed.payload, A("5"), terms.taker));
  // A maker who escrowed less than the terms say is caught before filling.
  await assert.rejects(
    openOtcTerms(taker.secretKey, sealed.kemCiphertext, sealed.payload, terms.maker, terms.taker, { ...order, sellAmount: 1n }),
    /do not match/,
  );
});

test("inheritance install/remove batches", () => {
  const module = A("7");
  const account = A("a");
  const g1 = A("b");
  const calls = inheritanceInstallCalls({
    inheritance: module, account, existingGuardians: [g1], threshold: 2,
    heirRoot: `0x${"11".repeat(32)}`, heirPubSeed: `0x${"22".repeat(32)}`, inactivityPeriod: 90n * 86400n,
  });
  const sg = decodeFunctionData({ abi: quantumAccountAbi, data: calls[0].data });
  assert.equal(sg.functionName, "setGuardians");
  assert.deepEqual(sg.args, [[g1, module], 2]);
  assert.equal(calls[1].target, module);
  const rm = inheritanceRemoveCalls({ inheritance: module, account, existingGuardians: [g1, module], threshold: 2 });
  assert.deepEqual(decodeFunctionData({ abi: quantumAccountAbi, data: rm[1].data }).args, [[g1], 1]);
  assert.throws(() => encodeInheritanceConfigure(`0x${"11".repeat(32)}`, `0x${"22".repeat(32)}`, 86400n), /30 and 3650/);
  const h = heirTree(keccak_256(enc.encode("heir")), 0, 2);
  assert.equal(h.epoch, HEIR_EPOCH_BASE);
  assert.equal(h.heirRoot.length, 66);
});
