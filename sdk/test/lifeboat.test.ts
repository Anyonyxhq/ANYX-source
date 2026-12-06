import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, type Address, type PublicClient, type WalletClient } from "viem";
import { runLifeboatWatch } from "../src/lifeboat.js";

const LIFEBOAT = getAddress("0x" + "1b".repeat(20));
const CANARY = getAddress("0x" + "ca".repeat(20));
const TOKEN = getAddress("0x" + "70".repeat(20));
const wallet = (i: number) => getAddress("0x" + (i + 1).toString(16).padStart(40, "0"));

interface Boat {
  /** Amount left to move. */
  left: bigint;
  /** coveredOf reverts for it (a hostile token makes the read too costly). */
  readFails?: boolean;
  /** Any evacuateMany range that includes it reverts. */
  evacFails?: boolean;
}

/** A frozen, post-Q-Day Lifeboat: evacuateMany moves everything in a range, or reverts if any wallet in it is hostile. */
function chain(boats: Boat[], o: { qday?: boolean; latched?: boolean } = {}) {
  const sent: string[] = [];
  const inRange = (args: readonly unknown[]) => {
    const [start, n] = (args as bigint[]).map(Number);
    return boats.slice(start, start + n);
  };
  const client = {
    readContract: async (p: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      if (p.address === CANARY) return p.functionName === "isQDay" ? false : true;
      switch (p.functionName) {
        case "isQDay":
          return o.qday ?? true;
        case "qdayAt":
          return o.latched === false ? 0n : 1n;
        case "registrantCount":
          return BigInt(boats.length);
        case "registrants": {
          const [start, n] = (p.args as bigint[]).map(Number);
          return boats.slice(start, start + n).map((_, k) => wallet(start + k));
        }
        case "coveredOf": {
          const i = Number(BigInt(p.args![0] as Address)) - 1;
          if (boats[i].readFails) throw new Error("MemoryOOG");
          return [[TOKEN], [boats[i].left]];
        }
      }
      throw new Error("unexpected read " + p.functionName);
    },
    simulateContract: async (p: { functionName: string; args: readonly unknown[] }) => {
      if (p.functionName === "evacuateMany" && inRange(p.args).some((b) => b.evacFails)) throw new Error("out of gas");
      return { request: p };
    },
    waitForTransactionReceipt: async () => ({ status: "success" }),
  } as unknown as PublicClient;
  const wc = {
    account: { address: getAddress("0x" + "ee".repeat(20)) },
    writeContract: async (r: { functionName: string; args: readonly unknown[] }) => {
      sent.push(`${r.functionName}(${r.args.join(",")})`);
      if (r.functionName === "evacuateMany") for (const b of inRange(r.args)) b.left = 0n;
      return "0x" + "00".repeat(32);
    },
  } as unknown as WalletClient;
  return { client, wc, sent };
}

test("before Q-Day the watcher only reads", async () => {
  const boats = [{ left: 5n }];
  const { client, wc, sent } = chain(boats, { qday: false });
  assert.deepEqual(await runLifeboatWatch(client, wc, LIFEBOAT, CANARY), []);
  assert.deepEqual(sent, []);
});

test("Q-Day is latched with sync() when nobody has yet", async () => {
  const { client, wc, sent } = chain([{ left: 0n }], { latched: false });
  await runLifeboatWatch(client, wc, LIFEBOAT, CANARY);
  assert.deepEqual(sent, ["sync()"]);
});

test("a wallet whose read fails is tried alone and cannot stop the others", async () => {
  const boats: Boat[] = [{ left: 0n, readFails: true, evacFails: true }, { left: 5n }, { left: 7n }];
  const { client, wc, sent } = chain(boats);
  const log = await runLifeboatWatch(client, wc, LIFEBOAT, CANARY);
  assert.deepEqual(sent, ["evacuateMany(1,2)"]);
  assert.equal(boats[1].left + boats[2].left, 0n);
  assert.ok(log.some((l) => l.startsWith("evacuation of wallet #0 failed")));
});

test("a readable wallet that breaks its batch is isolated by splitting", async () => {
  // Hostile wallet in the middle of a run; only it is left behind.
  const boats: Boat[] = Array.from({ length: 9 }, (_, i) => ({ left: BigInt(i + 1), evacFails: i === 4 }));
  const { client, wc } = chain(boats);
  const log = await runLifeboatWatch(client, wc, LIFEBOAT, CANARY, { batch: 20 });
  boats.forEach((b, i) => assert.equal(b.left, i === 4 ? 5n : 0n, `wallet #${i}`));
  assert.deepEqual(
    log.filter((l) => l.includes("failed")).map((l) => l.split(":")[0]),
    ["evacuation of wallet #4 failed"],
  );
});

test("many hostile wallets mixed with real ones: every real one is evacuated", async () => {
  const boats: Boat[] = Array.from({ length: 120 }, (_, i) => ({
    left: i % 3 === 0 ? 0n : BigInt(i),
    readFails: i % 7 === 0,
    evacFails: i % 7 === 0 || i % 11 === 0,
  }));
  const { client, wc } = chain(boats);
  await runLifeboatWatch(client, wc, LIFEBOAT, CANARY, { batch: 20 });
  boats.forEach((b, i) => {
    if (!b.evacFails) assert.equal(b.left, 0n, `wallet #${i}`);
  });
});

test("nothing is sent for wallets with nothing left", async () => {
  const boats: Boat[] = [{ left: 0n }, { left: 0n }, { left: 3n }, { left: 0n }];
  const { client, wc, sent } = chain(boats);
  await runLifeboatWatch(client, wc, LIFEBOAT, CANARY);
  assert.deepEqual(sent, ["evacuateMany(2,1)"]);
  const again = chain(boats);
  await runLifeboatWatch(again.client, again.wc, LIFEBOAT, CANARY);
  assert.deepEqual(again.sent, []);
});
