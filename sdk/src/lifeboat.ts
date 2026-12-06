/**
 * Quantum Lifeboat: reads for the app, and the watcher a keeper runs.
 *
 * The Lifeboat detects Q-Day by itself (its own floor on the canary's bait, code at the bait, the hub's signal), so
 * the watcher never has to poke anything to keep it armed. On Q-Day it latches the event with `sync()`, records it on
 * the canary too when the canary contract sees it, and evacuates every registered wallet in batches. Everything it
 * calls is permissionless: its key only pays gas.
 */
import type { Address, PublicClient, WalletClient } from "viem";
import { quantumCanaryAbi, quantumLifeboatAbi } from "./abi.js";

export interface LifeboatBoat {
  registered: boolean;
  haven: Address;
  pendingHaven: Address;
  /** Unix seconds when a pending haven change can be applied (0 when none). */
  pendingEta: number;
  tokens: { address: Address; movable: bigint }[];
}

const ZERO = "0x0000000000000000000000000000000000000000";

export async function readBoat(client: PublicClient, lifeboat: Address, wallet: Address): Promise<LifeboatBoat> {
  const [registered, boat, covered] = await Promise.all([
    client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "isRegistered", args: [wallet] }),
    client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "boatOf", args: [wallet] }),
    client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "coveredOf", args: [wallet] }),
  ]);
  const [haven, pendingHaven, pendingEta] = boat as readonly [Address, Address, bigint, readonly Address[]];
  const [tokens, amounts] = covered as readonly [readonly Address[], readonly bigint[]];
  return {
    registered: registered as boolean,
    haven,
    pendingHaven,
    pendingEta: Number(pendingEta),
    tokens: tokens.map((address, i) => ({ address, movable: amounts[i] ?? 0n })),
  };
}

export const hasPendingHaven = (b: LifeboatBoat) => b.pendingHaven !== ZERO;

export interface WatchOptions {
  /** Wallets per evacuateMany transaction (a batch that fails is split until the failing wallet stands alone). */
  batch?: number;
}

/**
 * One watcher round. Returns a log of what it did (empty when there was nothing to do).
 */
export async function runLifeboatWatch(
  client: PublicClient,
  wallet: WalletClient,
  lifeboat: Address,
  canary: Address,
  o: WatchOptions = {},
): Promise<string[]> {
  const account = wallet.account!;
  const log: string[] = [];
  const send = async (address: Address, abi: typeof quantumCanaryAbi | typeof quantumLifeboatAbi, functionName: string, args: readonly unknown[]) => {
    const { request } = await client.simulateContract({ account, address, abi, functionName, args } as never);
    const hash = await wallet.writeContract(request as never);
    const rc = await client.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    log.push(`${functionName}${args.length ? `(${args.join(", ")})` : ""}: ${hash}`);
  };

  const [qday, qdayAt] = await Promise.all([
    client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "isQDay" }) as Promise<boolean>,
    client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "qdayAt" }) as Promise<bigint>,
  ]);
  if (!qday) return log;

  // Latch Q-Day in the Lifeboat for good: the evidence (a balance below the floor) would vanish if the HYPE came back.
  if (qdayAt === 0n) await send(lifeboat, quantumLifeboatAbi, "sync", []);

  // Best effort: record it on the canary as well, when the canary contract itself sees the evidence.
  const [canaryQDay, triggered] = await Promise.all([
    client.readContract({ address: canary, abi: quantumCanaryAbi, functionName: "isQDay" }) as Promise<boolean>,
    client.readContract({ address: canary, abi: quantumCanaryAbi, functionName: "triggered" }) as Promise<boolean>,
  ]);
  if (canaryQDay && !triggered) {
    try {
      await send(canary, quantumCanaryAbi, "trigger", []);
    } catch (e) {
      log.push(`trigger skipped: ${(e as Error).message.split("\n")[0]}`);
    }
  }

  const count = Number(
    (await client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "registrantCount" })) as bigint,
  );
  const size = Math.max(1, o.batch ?? 20);

  // Sends evacuateMany for wallets [start, start + n). A range that fails is split in two until the wallet that breaks
  // it stands alone, so one hostile wallet (a stranger can register one with tokens built to exhaust gas) cannot hold
  // up anyone else. A failed send moves nothing, so retrying a part of the range is safe.
  const evacuate = async (start: number, n: number): Promise<void> => {
    try {
      await send(lifeboat, quantumLifeboatAbi, "evacuateMany", [BigInt(start), BigInt(n)]);
    } catch (e) {
      if (n === 1) {
        log.push(`evacuation of wallet #${start} failed: ${(e as Error).message.split("\n")[0]}`);
        return;
      }
      const half = Math.floor(n / 2);
      await evacuate(start, half);
      await evacuate(start + half, n - half);
    }
  };

  // After Q-Day the registrant list is frozen, so indexes are stable for the whole round.
  const PAGE = 50;
  for (let page = 0; page < count; page += PAGE) {
    const wallets = (await client.readContract({
      address: lifeboat,
      abi: quantumLifeboatAbi,
      functionName: "registrants",
      args: [BigInt(page), BigInt(PAGE)],
    })) as readonly Address[];
    // "left": something to move. "done": nothing to move, so no gas is spent on it. "suspect": the read failed
    // (a hostile token can make it too costly), so the wallet is tried on its own.
    const state = await Promise.all(
      wallets.map(async (w): Promise<"left" | "done" | "suspect"> => {
        try {
          const [, amounts] = (await client.readContract({ address: lifeboat, abi: quantumLifeboatAbi, functionName: "coveredOf", args: [w] })) as readonly [
            readonly Address[],
            readonly bigint[],
          ];
          return amounts.some((x) => x > 0n) ? "left" : "done";
        } catch {
          return "suspect";
        }
      }),
    );
    for (let i = 0; i < wallets.length; ) {
      if (state[i] === "done") {
        i += 1;
      } else if (state[i] === "suspect") {
        await evacuate(page + i, 1);
        i += 1;
      } else {
        // A run of readable wallets, at most `size` long, ending at the last one with something to move.
        let last = i;
        for (let j = i; j < wallets.length && j - i < size && state[j] !== "suspect"; j++) if (state[j] === "left") last = j;
        await evacuate(page + i, last - i + 1);
        i = last + 1;
      }
    }
  }
  return log;
}
