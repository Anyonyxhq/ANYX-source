/**
 * Mainnet relayer smoke test: a fresh Quantum Account sends PQ-signed ops through the public relayer only.
 * FUNDER_KEY funds the account with a few milli-HYPE; everything is swept back to it at the end.
 *   FUNDER_KEY=0x... RELAYER_URL=https://... npx tsx scripts/relayer-smoke.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, decodeEventLog, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysium, newMnemonic, masterFromMnemonic, QuantumWallet, encodeExecute, submitToRelayer, entryPointAbi, EXTERNAL, type UserOp } from "../src/index.js";

const RELAYER = process.env.RELAYER_URL!;
const dep = JSON.parse(readFileSync("../contracts/deployments/99901.json", "utf8"));
const client = createPublicClient({ chain: elysium, transport: http() });
const funder = privateKeyToAccount(process.env.FUNDER_KEY as Hex);
const funderWallet = createWalletClient({ chain: elysium, transport: http(), account: funder });

console.log("relayer health:", await (await fetch(`${RELAYER}/v1/health`)).json());

async function relay(w: QuantumWallet, op: UserOp, label: string) {
  const { txHash } = await submitToRelayer(RELAYER, await w.sign(op));
  const rc = await client.waitForTransactionReceipt({ hash: txHash });
  for (const l of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: entryPointAbi, data: l.data, topics: l.topics });
      if (ev.eventName === "UserOperationEvent") {
        console.log(`${ev.args.success ? "✔" : "✘"} ${label} via relayer`);
        console.log(`   tx ${txHash}  op cost ${formatEther(ev.args.actualGasCost)} HYPE (paid by the account)`);
        if (!ev.args.success) throw new Error("op failed");
      }
    } catch (e) {
      if ((e as Error).message === "op failed") throw e;
    }
  }
}

const phrase = newMnemonic();
const w = await QuantumWallet.create(masterFromMnemonic(phrase), { client, deployment: dep, height: 10 });
const dir = `${process.env.USERPROFILE ?? process.env.HOME}/.quantum-elysium`;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/smoke-${w.address}.phrase`, `${phrase}\n`, { mode: 0o600 });
console.log("Quantum Account:", w.address, "(test phrase saved locally)");

const relayerAddr = (await (await fetch(`${RELAYER}/v1/health`)).json()).relayer as Hex;
const relayerBefore = await client.getBalance({ address: relayerAddr });
await client.waitForTransactionReceipt({ hash: await funderWallet.sendTransaction({ to: w.address, value: parseEther("0.004") }) });

await relay(w, await w.buildOp(encodeExecute(funder.address, parseEther("0.0005"))), "deploy account + send 0.0005 HYPE");

// A tampered op must be refused before it costs the relayer anything.
const bad = await w.sign(await w.buildOp(encodeExecute(funder.address, 1n), { callGas: 120_000n }));
bad.callData = encodeExecute(funder.address, 2n);
await submitToRelayer(RELAYER, bad).then(
  () => { throw new Error("tampered op was accepted!"); },
  (e) => console.log("✔ tampered op refused:", (e as Error).message.slice(0, 80)),
);

await relay(w, await w.buildSweep(funder.address), "sweep balance + deposit back");
const relayerAfter = await client.getBalance({ address: relayerAddr });
console.log("relayer net:", formatEther(relayerAfter - relayerBefore), "HYPE (reimbursed by the account's ops)");
const dust = (await client.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [w.address] })) as bigint;
console.log("dust left in EntryPoint deposit:", formatEther(dust), "HYPE");
