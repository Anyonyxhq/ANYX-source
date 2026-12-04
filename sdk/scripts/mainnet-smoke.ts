/**
 * Mainnet smoke test: a fresh Quantum Account is created and used with post-quantum signatures only.
 * BUNDLER_KEY pays gas (and funds the account with a few milli-HYPE, which are swept back at the end).
 *   BUNDLER_KEY=0x... npx tsx scripts/mainnet-smoke.ts
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createPublicClient, createWalletClient, http, parseEther, formatEther, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  elysium,
  newMnemonic,
  masterFromMnemonic,
  QuantumWallet,
  encodeExecute,
  submitDirect,
  entryPointAbi,
  EXTERNAL,
  type UserOp,
} from "../src/index.js";

const dep = JSON.parse(readFileSync("../contracts/deployments/99901.json", "utf8"));
const client = createPublicClient({ chain: elysium, transport: http() });
const bundlerAcct = privateKeyToAccount(process.env.BUNDLER_KEY as `0x${string}`);
const bundler = createWalletClient({ chain: elysium, transport: http(), account: bundlerAcct });

async function send(w: QuantumWallet, op: UserOp, label: string) {
  const hash = await submitDirect(bundler, await w.sign(op));
  const rc = await client.waitForTransactionReceipt({ hash });
  for (const l of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: entryPointAbi, data: l.data, topics: l.topics });
      if (ev.eventName === "UserOperationEvent") {
        console.log(`${ev.args.success ? "✔" : "✘"} ${label}`);
        console.log(`   tx ${hash}`);
        console.log(`   op cost ${formatEther(ev.args.actualGasCost)} HYPE`);
        if (!ev.args.success) throw new Error("op failed");
      }
    } catch (e) {
      if ((e as Error).message === "op failed") throw e;
    }
  }
}

const phrase = newMnemonic();
const w = await QuantumWallet.create(masterFromMnemonic(phrase), { client, deployment: dep, height: 10 });
// Persist the test phrase BEFORE funding, so nothing can be stranded.
const dir = process.env.SECRETS_DIR ?? `${process.env.USERPROFILE ?? process.env.HOME}/.quantum-elysium`;
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}/smoke-${w.address}.phrase`, `${phrase}\n`, { mode: 0o600 });
console.log("Quantum Account:", w.address, "(test phrase saved locally)");
const fund = await bundler.sendTransaction({ to: w.address, value: parseEther("0.004") });
await client.waitForTransactionReceipt({ hash: fund });

await send(w, await w.buildOp(encodeExecute(bundlerAcct.address, parseEther("0.001"))), "deploy account + send 0.001 HYPE (PQ-signed)");

// Sweep everything back: balance + EntryPoint deposit (unused gas is refunded there, not to the balance).
await send(w, await w.buildSweep(bundlerAcct.address), "sweep balance + deposit back");
console.log("dust left in EntryPoint deposit (this op's unused gas):", formatEther((await client.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [w.address] })) as bigint), "HYPE");
console.log("FeeCollector received:", formatEther(await client.getBalance({ address: dep.feeCollector })), "HYPE");
