import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Hex, type PublicClient } from "viem";
import { getUserOperationHash } from "viem/account-abstraction";
import { FOREIGN_GAP, MemoryStore, QuantumWallet, computeUserOpHash, type UserOp } from "../src/account.js";
import { EXTERNAL } from "../src/addresses.js";
import { rootOf, toHex } from "../src/qwots.js";

const H = 4;
const master = new Uint8Array(32).map((_, i) => i + 3);
const deployment = { factory: getAddress("0x" + "11".repeat(20)), paymaster: getAddress("0x" + "22".repeat(20)) };

/** Undeployed accounts; the factory address depends on the salt (like CREATE2). */
function stubClient(): PublicClient {
  return {
    getCode: async () => "0x",
    readContract: async (p: { functionName: string; args?: readonly unknown[] }) => {
      if (p.functionName === "getAddress") {
        const salt = (p.args?.[2] as bigint) ?? 0n;
        return getAddress("0x" + (salt + 1n).toString(16).padStart(40, "0"));
      }
      throw new Error(`unexpected read ${p.functionName}`);
    },
  } as unknown as PublicClient;
}

test("accounts built from one phrase share the one-time key counter (no leaf signed twice across salts)", async () => {
  const store = new MemoryStore();
  const client = stubClient();
  const a = await QuantumWallet.create(master, { client, deployment, height: H, store, salt: 0n, newPhrase: true });
  const b = await QuantumWallet.create(master, { client, deployment, height: H, store, salt: 1n, newPhrase: true });
  assert.notEqual(a.address, b.address);
  assert.equal(toHex(rootOf(a.genesis)), toHex(rootOf(b.genesis)), "same tree");

  assert.equal(await a.reserveLeaf(a.genesis), 0);
  assert.equal(await a.reserveLeaf(a.genesis), 1);
  assert.equal(await b.reserveLeaf(b.genesis), 2, "second account continues, never restarts at 0");
  assert.equal(await a.reserveLeaf(a.genesis), 3);
});

test("a counter stored under the old per-account key is never lowered", async () => {
  const store = new MemoryStore();
  const a = await QuantumWallet.create(master, { client: stubClient(), deployment, height: H, store });
  store.set(`qwots:leaf:${a.address}:${toHex(rootOf(a.genesis))}`, "5");
  assert.equal(await a.reserveLeaf(a.genesis), 6);
  assert.equal(await a.keysLeft(), (1 << H) - 7);
});

test("concurrent reservations never hand out the same key", async () => {
  const w = await QuantumWallet.create(master, { client: stubClient(), deployment, height: H, store: new MemoryStore(), newPhrase: true });
  const leaves = await Promise.all(Array.from({ length: 8 }, () => w.reserveLeaf(w.genesis)));
  assert.equal(new Set(leaves).size, 8);
});

/** A deployed account whose usedBitmap shows `used` leaves, as if another device had signed them. */
function deployedClient(used: number[]): PublicClient {
  return {
    getCode: async () => "0x60",
    readContract: async (p: { functionName: string; args?: readonly unknown[] }) => {
      if (p.functionName === "getAddress") return getAddress("0x" + "33".repeat(20));
      if (p.functionName === "usedBitmap") {
        const word = Number(p.args?.[1] as bigint);
        return used.filter((l) => l >> 8 === word).reduce((b, l) => b | (1n << BigInt(l & 255)), 0n);
      }
      throw new Error(`unexpected read ${p.functionName}`);
    },
  } as unknown as PublicClient;
}

test("keys used by another device push this one past a safety gap", async () => {
  const store = new MemoryStore();
  const w = await QuantumWallet.create(master, { client: deployedClient([0, 1, 2]), deployment, height: 6, store });
  const first = await w.reserveLeaf(w.genesis);
  assert.equal(first, 2 + 1 + FOREIGN_GAP, "a fresh device skips the keys the other one may still hold");
  assert.equal(await w.reserveLeaf(w.genesis), first + 1, "then it counts on from its own mark");
});

test("imported or restored words never start at key 0, even on an account that is not deployed yet", async () => {
  // the same words may have signed operations elsewhere that never landed, so nothing on chain shows them
  const w = await QuantumWallet.create(master, { client: stubClient(), deployment, height: 6, store: new MemoryStore() });
  assert.equal(await w.reserveLeaf(w.genesis), FOREIGN_GAP);
  assert.equal(await w.reserveLeaf(w.genesis), FOREIGN_GAP + 1, "then it counts on from its own mark");
});

test("near the end of a tree the safety gap stops at the last key, so a rotation can still be signed", async () => {
  const w = await QuantumWallet.create(master, { client: stubClient(), deployment, height: H, store: new MemoryStore() });
  assert.equal(await w.reserveLeaf(w.genesis), (1 << H) - 1, "the last key, not an exhausted tree");
  await assert.rejects(w.reserveLeaf(w.genesis), /exhausted/);
});

test("a new phrase never resets a counter this store already holds", async () => {
  const store = new MemoryStore();
  const a = await QuantumWallet.create(master, { client: stubClient(), deployment, height: H, store, newPhrase: true });
  assert.equal(await a.reserveLeaf(a.genesis), 0);
  assert.equal(await a.reserveLeaf(a.genesis), 1);
  const again = await QuantumWallet.create(master, { client: stubClient(), deployment, height: H, store, newPhrase: true });
  assert.equal(await again.reserveLeaf(again.genesis), 2);
});

const op: UserOp = {
  sender: getAddress("0x" + "ab".repeat(20)),
  nonce: 7n,
  initCode: "0x1234",
  callData: "0xb61d27f6",
  accountGasLimits: ("0x" + "00".repeat(13) + "0186a0" + "00".repeat(13) + "030d40") as Hex,
  preVerificationGas: 60_000n,
  gasFees: ("0x" + "00".repeat(12) + "3b9aca00" + "00".repeat(12) + "77359400") as Hex,
  paymasterAndData: "0x",
  signature: "0x",
};

test("the operation hash is the ERC-4337 v0.7 hash, computed locally", () => {
  const viemHash = getUserOperationHash({
    chainId: 99901,
    entryPointAddress: EXTERNAL.entryPoint,
    entryPointVersion: "0.7",
    userOperation: {
      sender: op.sender,
      nonce: op.nonce,
      factory: "0x1234" as Hex,
      factoryData: "0x",
      callData: op.callData,
      callGasLimit: 200_000n,
      verificationGasLimit: 100_000n,
      preVerificationGas: op.preVerificationGas,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 2_000_000_000n,
      signature: "0x",
    },
  });
  // viem's v0.7 packer joins factory ‖ factoryData into initCode, which the local hash takes as is
  assert.equal(computeUserOpHash({ ...op, initCode: "0x1234" }, 99901), viemHash);
  assert.notEqual(computeUserOpHash(op, 99901), computeUserOpHash(op, 1), "bound to the chain");
});

test("a dishonest RPC cannot choose what a one-time key signs, and no key is spent finding out", async () => {
  const store = new MemoryStore();
  const lying = {
    ...stubClient(),
    chain: { id: 99901 },
    readContract: async (p: { functionName: string; args?: readonly unknown[] }) => {
      if (p.functionName === "getUserOpHash") return "0x" + "66".repeat(32);
      return (stubClient() as unknown as { readContract: (x: unknown) => Promise<unknown> }).readContract(p);
    },
  } as unknown as PublicClient;
  const w = await QuantumWallet.create(master, { client: lying, deployment, height: H, store, newPhrase: true });
  await assert.rejects(w.sign({ ...op, sender: w.address }), /different operation hash/);
  assert.equal(await w.reserveLeaf(w.genesis), 0, "the failed signing did not reserve a key");

  const honest = {
    ...stubClient(),
    chain: { id: 99901 },
    readContract: async (p: { functionName: string; args?: readonly unknown[] }) => {
      if (p.functionName === "getUserOpHash") return computeUserOpHash(p.args?.[0] as UserOp, 99901);
      return (stubClient() as unknown as { readContract: (x: unknown) => Promise<unknown> }).readContract(p);
    },
  } as unknown as PublicClient;
  const h = await QuantumWallet.create(master, { client: honest, deployment, height: H, store: new MemoryStore(), newPhrase: true });
  const signed = await h.sign({ ...op, sender: h.address });
  assert.ok(signed.signature.length > 1000, "signs when the RPC agrees");
});
