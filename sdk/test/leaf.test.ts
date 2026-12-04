import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type PublicClient } from "viem";
import { FOREIGN_GAP, MemoryStore, QuantumWallet } from "../src/account.js";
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
  const a = await QuantumWallet.create(master, { client, deployment, height: H, store, salt: 0n });
  const b = await QuantumWallet.create(master, { client, deployment, height: H, store, salt: 1n });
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
  const w = await QuantumWallet.create(master, { client: stubClient(), deployment, height: H, store: new MemoryStore() });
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
