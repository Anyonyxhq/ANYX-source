/**
 * Permissionless upkeep of the flywheel. Anyone can run it: the caller's key only pays gas.
 *   claimMontraFees → distribute → buyback (largest chunk within the impact bound) → canary.poke
 */
import { parseAbi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { feeCollectorAbi } from "./abi.js";
import { EXTERNAL } from "./addresses.js";

const hookAbi = parseAbi(["function recipientOf(bytes32 poolId) view returns (address)"]);

/** Whether the collector receives this pool's creator fees (only the pool's recipient can claim them). */
export async function collectsCreatorFees(client: PublicClient, collector: Address, poolId: Hex): Promise<boolean> {
  const r = await client.readContract({ address: EXTERNAL.montra.hook, abi: hookAbi, functionName: "recipientOf", args: [poolId] });
  return r.toLowerCase() === collector.toLowerCase();
}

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

/**
 * `claim`: whether to claim the Montra fees this run (it pays gas whatever is claimable, so callers space it out).
 * `minDistribute`: distribute only from this amount up, so a 1-wei donation cannot make every run send a transaction.
 */
export async function runKeeper(
  client: PublicClient,
  wallet: WalletClient,
  collector: Address,
  poolId: Hex,
  o: { claim?: boolean; minDistribute?: bigint } = {},
) {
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
  if (o.claim ?? true) {
    if (!(await collectsCreatorFees(client, collector, poolId))) {
      log.push("claim skipped: the pool's creator fees go to another recipient");
    } else {
      try {
        await send("claimMontraFees", [EXTERNAL.montra.hook, poolId]);
      } catch (e) {
        log.push(`claim skipped: ${(e as Error).message.split("\n")[0]}`);
      }
    }
  }
  const distributable = (await client.readContract({ address: collector, abi: feeCollectorAbi, functionName: "distributable" })) as bigint;
  if (distributable > 0n && distributable >= (o.minDistribute ?? 1n)) await send("distribute", []);
  const chunk = await planBuyback(client, collector, account.address);
  if (chunk > 0n) await send("buyback", [chunk]);
  return log;
}
