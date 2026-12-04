import { parseEventLogs, type Address, type Hex, type WalletClient } from "viem";
import { submitDirect, submitToRelayer, type UserOp } from "@sdk/account.js";
import { entryPointAbi } from "@sdk/abi.js";
import { EXTERNAL } from "@sdk/addresses.js";
import { publicClient } from "./clients";
import { RELAYER_URL } from "../config";

export type SubmitPath = { kind: "relayer"; url: string } | { kind: "wallet"; client: WalletClient };

/** Errors that say nothing about the op itself: the RPC or the network hiccuped. Reverts are never in this list. */
const TRANSIENT = /RPC error|RPC Request failed|HTTP request failed|request timed out|timed? ?out|Failed to fetch|NetworkError|Load failed|rate limited|relayer 5\d\d/i;
const RETRY_DELAYS = [1500, 4000, 8000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * If the op's nonce is already used, the op (or this very signed copy) landed: returns its bundle transaction.
 * Covers a submit whose response was lost after the transaction went out.
 */
async function landedTx(op: UserOp): Promise<Hex | undefined> {
  try {
    const now = (await publicClient.readContract({
      address: EXTERNAL.entryPoint,
      abi: entryPointAbi,
      functionName: "getNonce",
      args: [op.sender, op.nonce >> 64n],
    })) as bigint;
    if (now <= op.nonce) return undefined;
    const latest = await publicClient.getBlockNumber();
    const logs = await publicClient.getContractEvents({
      address: EXTERNAL.entryPoint,
      abi: entryPointAbi,
      eventName: "UserOperationEvent",
      args: { sender: op.sender },
      fromBlock: latest > 5_000n ? latest - 5_000n : 0n,
    });
    return logs.find((l) => l.args.nonce === op.nonce)?.transactionHash ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Submits a signed op. Re-sending the SAME signed op is safe (same message, same one-time key), so a relayer
 * submission that fails for a network or RPC reason is retried instead of wasting the key that signed it.
 */
export async function sendSignedOp(op: UserOp, path: SubmitPath): Promise<Hex> {
  if (path.kind === "wallet") return submitDirect(path.client, op);
  for (let i = 0; ; i++) {
    try {
      return (await submitToRelayer(path.url, op)).txHash;
    } catch (e) {
      const landed = await landedTx(op);
      if (landed) return landed;
      const msg = e instanceof Error ? e.message : String(e);
      if (i >= RETRY_DELAYS.length || !TRANSIENT.test(msg)) throw e;
      await sleep(RETRY_DELAYS[i]);
    }
  }
}

export interface OpOutcome {
  txHash: Hex;
  success: boolean;
  actualGasCost?: bigint;
  userOpHash?: Hex;
  blockNumber: bigint;
  found: boolean;
}

/**
 * Waits for the bundle transaction and reads the UserOperationEvent of this exact operation (success or failure):
 * matched by its locally computed hash, so another operation of the same account in the bundle is never mistaken
 * for it.
 */
export async function waitForUserOp(txHash: Hex, sender: Address, userOpHash: Hex): Promise<OpOutcome> {
  const rc = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
  const evs = parseEventLogs({ abi: entryPointAbi, logs: rc.logs, eventName: "UserOperationEvent" }).filter(
    (l) => l.args.sender.toLowerCase() === sender.toLowerCase() && l.args.userOpHash.toLowerCase() === userOpHash.toLowerCase(),
  );
  const ev = evs[evs.length - 1];
  if (!ev) return { txHash, success: false, blockNumber: rc.blockNumber, found: false };
  return {
    txHash,
    success: ev.args.success,
    actualGasCost: ev.args.actualGasCost,
    userOpHash: ev.args.userOpHash,
    blockNumber: rc.blockNumber,
    found: true,
  };
}

export const relayerPath = (): SubmitPath | null => (RELAYER_URL ? { kind: "relayer", url: RELAYER_URL } : null);
