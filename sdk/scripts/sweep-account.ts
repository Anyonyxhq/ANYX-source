/**
 * Empties a Quantum Account (HYPE balance + EntryPoint deposit) to an address.
 * The phrase is read from a file so it never appears in shell history or logs.
 *   BUNDLER_KEY=0x... npx tsx scripts/sweep-account.ts <phrase-file> <to> [deployment.json]
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, http, formatEther, getAddress, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysium, masterFromMnemonic, QuantumWallet, submitDirect, entryPointAbi, EXTERNAL } from "../src/index.js";

const [phraseFile, toArg, depFile = "../contracts/deployments/99901.json"] = process.argv.slice(2);
if (!phraseFile || !toArg) throw new Error("usage: sweep-account.ts <phrase-file> <to> [deployment.json]");
const to = getAddress(toArg.toLowerCase());
const dep = JSON.parse(readFileSync(depFile, "utf8"));
const client = createPublicClient({ chain: elysium, transport: http() });
const bundler = createWalletClient({ chain: elysium, transport: http(), account: privateKeyToAccount(process.env.BUNDLER_KEY as `0x${string}`) });

const w = await QuantumWallet.create(masterFromMnemonic(readFileSync(phraseFile, "utf8").trim()), { client, deployment: dep, height: 10 });
const show = async (label: string) => {
  const [bal, depo] = await Promise.all([
    client.getBalance({ address: w.address }),
    client.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [w.address] }),
  ]);
  console.log(`${label}: balance ${formatEther(bal)} + EntryPoint deposit ${formatEther(depo as bigint)} HYPE`);
};
console.log("Quantum Account:", w.address);
await show("before");
const hash = await submitDirect(bundler, await w.sign(await w.buildSweep(to)));
const rc = await client.waitForTransactionReceipt({ hash });
for (const l of rc.logs) {
  try {
    const ev = decodeEventLog({ abi: entryPointAbi, data: l.data, topics: l.topics });
    if (ev.eventName === "UserOperationEvent")
      console.log(`${ev.args.success ? "✔" : "✘"} sweep → ${to}  tx ${hash}  op cost ${formatEther(ev.args.actualGasCost)} HYPE`);
  } catch {}
}
await show("after");
