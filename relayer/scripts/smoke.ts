/** Relayer smoke test on the local fork: a fresh 24-word Quantum Account sends HYPE through the relayer. */
import { readFileSync } from "node:fs";
import { createPublicClient, createTestClient, http, parseEther, formatEther } from "viem";
import { elysium } from "../../sdk/src/addresses.js";
import { newMnemonic, masterFromMnemonic } from "../../sdk/src/seed.js";
import { QuantumWallet, encodeExecute, submitToRelayer } from "../../sdk/src/account.js";

const RPC = "http://127.0.0.1:8547";
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const client = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
const dep = JSON.parse(readFileSync(`../contracts/deployments/${process.env.DEPLOY_TAG ?? "local-fork"}.json`, "utf8"));

const w = await QuantumWallet.create(masterFromMnemonic(newMnemonic()), { client, deployment: dep, height: 6 });
await test.setBalance({ address: w.address, value: parseEther("1") });
const to = "0x000000000000000000000000000000000000c0de" as const;
const before = await client.getBalance({ address: to });
const op = await w.sign(await w.buildOp(encodeExecute(to, parseEther("0.2"))));
const { txHash } = await submitToRelayer("http://127.0.0.1:8788", op);
await client.waitForTransactionReceipt({ hash: txHash });
console.log("relayed", txHash, "recipient +", formatEther((await client.getBalance({ address: to })) - before), "HYPE");

// A tampered signature must be refused before the relayer spends gas.
const bad = await w.sign(await w.buildOp(encodeExecute(to, parseEther("0.2"))));
const flipped = (bad.signature.slice(0, 100) + (bad.signature[100] === "0" ? "1" : "0") + bad.signature.slice(101)) as `0x${string}`;
try {
  await submitToRelayer("http://127.0.0.1:8788", { ...bad, signature: flipped });
  console.log("UNEXPECTED: tampered op accepted");
} catch (e) {
  console.log("tampered op refused:", (e as Error).message);
}
