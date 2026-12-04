/**
 * Permissionless upkeep of the flywheel. Anyone can run it: the caller's key only pays gas.
 *   claimMontraFees → distribute → buyback (largest chunk within the impact bound) → canary.poke
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { feeCollectorAbi } from "./abi.js";
import { EXTERNAL } from "./addresses.js";

/** Largest buyback amount that currently fits the price-impact bound (simulated, halving). */
export async function planBuyback(client: PublicClient, collector: Address, from: Address): Promise<bigint> {
  let amt = (await client.readContract({ address: collector, abi: feeCollectorAbi, functionName: "buybackReserve" })) as bigint;
  const max = (await client.readContract({ address: collector, abi: feeCollectorAbi, functionName: "maxBuybackIn" })) as bigint;
  if (amt > max) amt = max;
  while (amt > 10n ** 12n) {
    try {
      await client.simulateContract({ account: from, address: collector, abi: feeCollectorAbi, functionName: "buyback", args: [amt] });
      return amt;
    } catch {
      amt /= 2n;
    }
  }
  return 0n;
}

export async function runKeeper(client: PublicClient, wallet: WalletClient, collector: Address, poolId: Hex) {
  const account = wallet.account!;
  const log: string[] = [];
  const send = async (fn: "claimMontraFees" | "distribute" | "buyback", args: readonly unknown[]) => {
    const { request } = await client.simulateContract({
      account,
      address: collector,
      abi: feeCollectorAbi,
      functionName: fn,
      args: args as never,
    });
    const hash = await wallet.writeContract(request);
    await client.waitForTransactionReceipt({ hash });
    log.push(`${fn}: ${hash}`);
  };
  try {
    await send("claimMontraFees", [EXTERNAL.montra.hook, poolId]);
  } catch (e) {
    log.push(`claim skipped: ${(e as Error).message.split("\n")[0]}`);
  }
  const distributable = (await client.readContract({ address: collector, abi: feeCollectorAbi, functionName: "distributable" })) as bigint;
  if (distributable > 0n) await send("distribute", []);
  const chunk = await planBuyback(client, collector, account.address);
  if (chunk > 0n) await send("buyback", [chunk]);
  return log;
}
