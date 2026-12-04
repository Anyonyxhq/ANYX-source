import type { Address, Hex } from "viem";
import { quantumAccountAbi, quantumInheritanceAbi } from "@sdk/abi.js";
import { publicClient } from "./clients";

export interface PlanView {
  configured: boolean;
  /** The account's EntryPoint nonce moved since the module last looked (a trigger would only record it). */
  activeNow: boolean;
  /** Earliest unix time `trigger` can propose. */
  triggerableAt: number;
  /** The module is one of the account's guardians. */
  isGuardian: boolean;
  heirRoot?: Hex;
  heirPubSeed?: Hex;
  periodSec: number;
  lastActiveAt: number;
  triggeredAt: number;
  /** The account's current key root. */
  accountRoot?: Hex;
  deployed: boolean;
  /** A pending recovery on the account, if any. */
  recovery?: { root: Hex; pubSeed: Hex; readyAt: number; id: bigint };
  guardianThreshold?: number;
  /** The heir already controls the account. */
  inherited: boolean;
  /** The pending recovery is the heir's. */
  heirRecoveryPending: boolean;
}

const ZERO32 = /^0x0*$/;

export async function readPlan(module: Address, account: Address): Promise<PlanView> {
  const c = publicClient;
  const code = await c.getCode({ address: account });
  const deployed = !!code && code !== "0x";
  const [status, plan, root, recovery, threshold] = await Promise.all([
    c.readContract({ address: module, abi: quantumInheritanceAbi, functionName: "status", args: [account] }) as Promise<readonly [boolean, boolean, bigint, boolean]>,
    c.readContract({ address: module, abi: quantumInheritanceAbi, functionName: "planOf", args: [account] }) as Promise<{
      heirRoot: Hex;
      heirPubSeed: Hex;
      inactivityPeriod: bigint;
      lastActiveAt: bigint;
      triggeredAt: bigint;
    }>,
    deployed ? (c.readContract({ address: account, abi: quantumAccountAbi, functionName: "root" }) as Promise<Hex>) : undefined,
    deployed ? (c.readContract({ address: account, abi: quantumAccountAbi, functionName: "recovery" }) as Promise<readonly [Hex, Hex, bigint, bigint]>) : undefined,
    deployed ? (c.readContract({ address: account, abi: quantumAccountAbi, functionName: "guardianThreshold" }) as Promise<number | bigint>) : undefined,
  ]);
  const configured = status[0];
  const rec = recovery && !ZERO32.test(recovery[0]) ? { root: recovery[0], pubSeed: recovery[1], readyAt: Number(recovery[2]), id: BigInt(recovery[3]) } : undefined;
  const heirRoot = configured ? plan.heirRoot : undefined;
  return {
    configured,
    activeNow: status[1],
    triggerableAt: Number(status[2]),
    isGuardian: status[3],
    heirRoot,
    heirPubSeed: configured ? plan.heirPubSeed : undefined,
    periodSec: Number(plan.inactivityPeriod),
    lastActiveAt: Number(plan.lastActiveAt),
    triggeredAt: Number(plan.triggeredAt),
    accountRoot: root,
    deployed,
    recovery: rec,
    guardianThreshold: threshold === undefined ? undefined : Number(threshold),
    inherited: !!heirRoot && !!root && root.toLowerCase() === heirRoot.toLowerCase(),
    heirRecoveryPending: !!heirRoot && !!rec && rec.root.toLowerCase() === heirRoot.toLowerCase(),
  };
}

export const DAY = 86_400;
