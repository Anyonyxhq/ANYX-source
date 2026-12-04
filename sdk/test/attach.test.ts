import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { QuantumWallet } from "../src/account.js";
import { heirTree } from "../src/extras.js";
import { generateTree, rootOf, toHex } from "../src/qwots.js";
import { quantumAccountAbi } from "../src/abi.js";

const H = 4; // tiny trees keep the test fast
const ACCOUNT = getAddress("0x" + "ab".repeat(20));
const master = new Uint8Array(32).map((_, i) => i + 7);

/** A read-only client stub answering the few calls QuantumWallet makes. */
function stubClient(state: { root: Hex; epoch: bigint; code?: Hex; factoryAddress?: Address }): PublicClient {
  return {
    getCode: async () => state.code ?? "0x6001",
    readContract: async (p: { functionName: string }) => {
      if (p.functionName === "root") return state.root;
      if (p.functionName === "epoch") return state.epoch;
      if (p.functionName === "getAddress") return state.factoryAddress ?? ACCOUNT;
      if (p.functionName === "usedBitmap") return 0n;
      throw new Error(`unexpected read ${p.functionName}`);
    },
  } as unknown as PublicClient;
}

const deployment = { factory: getAddress("0x" + "11".repeat(20)), paymaster: getAddress("0x" + "22".repeat(20)) };

test("attach finds the heir tree that controls an inherited account and rotates to the next heir tree", async () => {
  const heir1 = heirTree(master, 1, H);
  // The account was inherited (heir tree 0) and the heir has rotated once since: on-chain epoch 5, heir tree 1.
  const client = stubClient({ root: heir1.heirRoot, epoch: 5n });
  const w = await QuantumWallet.attach(master, ACCOUNT, { client, deployment, height: H });
  assert.equal(w.address, ACCOUNT);
  assert.equal(toHex(rootOf(await w.currentTree())), heir1.heirRoot);
  assert.equal(toHex(rootOf(w.genesis)), heir1.heirRoot);

  // Rotation moves to heir tree 2 (epoch HEIR_EPOCH_BASE + 2), never to the master's ordinary epochs.
  const rot = decodeFunctionData({ abi: quantumAccountAbi, data: await w.rotationCallData() });
  const inner = decodeFunctionData({ abi: quantumAccountAbi, data: (rot.args as readonly [Address, bigint, Hex])[2] });
  assert.equal(inner.functionName, "rotateKey");
  assert.equal((inner.args as readonly [Hex, Hex])[0], heirTree(master, 2, H).heirRoot);
  assert.notEqual((inner.args as readonly [Hex, Hex])[0], toHex(rootOf(generateTree(master, 6, H))));
});

test("attach refuses an account this phrase does not control, and an undeployed address", async () => {
  const other = heirTree(new Uint8Array(32).fill(9), 0, H);
  await assert.rejects(
    QuantumWallet.attach(master, ACCOUNT, { client: stubClient({ root: other.heirRoot, epoch: 1n }), deployment, height: H, heirTrees: 2 }),
    /does not control/,
  );
  await assert.rejects(
    QuantumWallet.attach(master, ACCOUNT, { client: stubClient({ root: other.heirRoot, epoch: 1n, code: "0x" }), deployment, height: H }),
    /No account is deployed/,
  );
});

test("create keeps mapping on-chain epoch e to master epoch e", async () => {
  const t2 = generateTree(master, 2, H);
  const client = stubClient({ root: toHex(rootOf(t2)), epoch: 2n });
  const w = await QuantumWallet.create(master, { client, deployment, height: H });
  assert.equal(toHex(rootOf(await w.currentTree())), toHex(rootOf(t2)));
  assert.equal(toHex(rootOf(await w.tree(3))), toHex(rootOf(generateTree(master, 3, H))));
});
