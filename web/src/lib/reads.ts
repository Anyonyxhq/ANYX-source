import { erc20Abi, type Address, type Hex } from "viem";
import { CANARY_ADDRESS } from "@sdk/canary.js";
import { quantumCanaryAbi, feeCollectorAbi, quantumStakingAbi, quantumHubAbi } from "@sdk/abi.js";
import { publicClient } from "./clients";
import { DEPLOYMENT } from "../config";

const c = publicClient;

export interface CanaryState {
  address: Address;
  bounty: bigint;
  /** Undefined when the QuantumCanary contract is not configured. */
  contract?: {
    floor: bigint;
    isQDay: boolean;
    triggered: boolean;
    triggeredAt: bigint;
    counter: number;
    pubX: bigint;
    pubY: bigint;
  };
}

export async function readCanary(): Promise<CanaryState> {
  const a = DEPLOYMENT.canary;
  if (!a) {
    return { address: CANARY_ADDRESS, bounty: await c.getBalance({ address: CANARY_ADDRESS }) };
  }
  const [addr, bounty, floor, isQDay, triggered, triggeredAt, counter, pubX, pubY] = await Promise.all([
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "canary" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "bounty" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "floor" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "isQDay" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "triggered" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "triggeredAt" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "counter" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "pubX" }),
    c.readContract({ address: a, abi: quantumCanaryAbi, functionName: "pubY" }),
  ]);
  return {
    address: addr as Address,
    bounty: bounty as bigint,
    contract: {
      floor: floor as bigint,
      isQDay: isQDay as boolean,
      triggered: triggered as boolean,
      triggeredAt: BigInt(triggeredAt as bigint | number),
      counter: Number(counter),
      pubX: pubX as bigint,
      pubY: pubY as bigint,
    },
  };
}

export interface CollectorStats {
  totalMontraClaimed: bigint;
  totalBurned: bigint;
  totalHypeSpent: bigint;
  totalToStakers: bigint;
  totalToCanary: bigint;
  totalToOps: bigint;
  buybackReserve: bigint;
  distributable: bigint;
  maxBuybackIn: bigint;
  minBuybackInterval: bigint;
  maxImpactBps: number;
  lastBuyback: bigint;
  stakersBps: number;
  canaryBps: number;
  opsBps: number;
  opsTreasury: Address;
  pendingSplit: { stakersBps: number; canaryBps: number; opsBps: number; ops: Address; eta: bigint } | null;
  balance: bigint;
}

export async function readCollector(): Promise<CollectorStats | null> {
  const a = DEPLOYMENT.feeCollector;
  if (!a) return null;
  const r = <F extends string>(functionName: F) =>
    c.readContract({ address: a, abi: feeCollectorAbi, functionName: functionName as never }) as Promise<unknown>;
  const [m, b, s, ts, tc, to, rsv, dist, maxIn, interval, impact, last, sb, cb, ob, ops, pending, bal] = await Promise.all([
    r("totalMontraClaimed"),
    r("totalBurned"),
    r("totalHypeSpent"),
    r("totalToStakers"),
    r("totalToCanary"),
    r("totalToOps"),
    r("buybackReserve"),
    r("distributable"),
    r("maxBuybackIn"),
    r("minBuybackInterval"),
    r("maxImpactBps"),
    r("lastBuyback"),
    r("stakersBps"),
    r("canaryBps"),
    r("opsBps"),
    r("opsTreasury"),
    r("pendingSplit").catch(() => null),
    c.getBalance({ address: a }),
  ]);
  const p = pending as readonly [number, number, number, Address, bigint] | null;
  return {
    totalMontraClaimed: m as bigint,
    totalBurned: b as bigint,
    totalHypeSpent: s as bigint,
    totalToStakers: ts as bigint,
    totalToCanary: tc as bigint,
    totalToOps: to as bigint,
    buybackReserve: rsv as bigint,
    distributable: dist as bigint,
    maxBuybackIn: maxIn as bigint,
    minBuybackInterval: BigInt(interval as bigint),
    maxImpactBps: Number(impact),
    lastBuyback: BigInt(last as bigint),
    stakersBps: Number(sb),
    canaryBps: Number(cb),
    opsBps: Number(ob),
    opsTreasury: ops as Address,
    pendingSplit:
      p && BigInt(p[4]) > 0n
        ? { stakersBps: Number(p[0]), canaryBps: Number(p[1]), opsBps: Number(p[2]), ops: p[3], eta: BigInt(p[4]) }
        : null,
    balance: bal,
  };
}

export interface StakingTotals {
  address: Address;
  totalStaked: bigint;
  totalRewards: bigint;
}

export async function stakingAddress(): Promise<Address | undefined> {
  if (DEPLOYMENT.staking) return DEPLOYMENT.staking;
  if (!DEPLOYMENT.hub) return undefined;
  const s = (await c.readContract({ address: DEPLOYMENT.hub, abi: quantumHubAbi, functionName: "staking" })) as Address;
  return /^0x0{40}$/i.test(s) ? undefined : s;
}

export async function tokenAddress(): Promise<Address | undefined> {
  if (DEPLOYMENT.token) return DEPLOYMENT.token;
  if (!DEPLOYMENT.hub) return undefined;
  const t = (await c.readContract({ address: DEPLOYMENT.hub, abi: quantumHubAbi, functionName: "utilityToken" })) as Address;
  return /^0x0{40}$/i.test(t) ? undefined : t;
}

export async function readStakingTotals(): Promise<StakingTotals | null> {
  const a = await stakingAddress();
  if (!a) return null;
  const [totalStaked, totalRewards] = await Promise.all([
    c.readContract({ address: a, abi: quantumStakingAbi, functionName: "totalStaked" }),
    c.readContract({ address: a, abi: quantumStakingAbi, functionName: "totalRewards" }),
  ]);
  return { address: a, totalStaked: totalStaked as bigint, totalRewards: totalRewards as bigint };
}

export interface HubParams {
  opFee: bigint;
  mailFee: bigint;
  tier1DiscountBps: number;
  tier1: bigint;
  tier2: bigint;
  tier3: bigint;
}

export async function readHubParams(): Promise<HubParams | null> {
  if (!DEPLOYMENT.hub) return null;
  const p = (await c.readContract({ address: DEPLOYMENT.hub, abi: quantumHubAbi, functionName: "params" })) as readonly [
    bigint,
    bigint,
    number,
    bigint,
    bigint,
    bigint,
  ];
  return { opFee: p[0], mailFee: p[1], tier1DiscountBps: Number(p[2]), tier1: p[3], tier2: p[4], tier3: p[5] };
}

export async function readTokenTotals(token: Address) {
  const [supply, dead] = await Promise.all([
    c.readContract({ address: token, abi: erc20Abi, functionName: "totalSupply" }),
    c.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: ["0x000000000000000000000000000000000000dEaD"] }),
  ]);
  return { supply, dead };
}

export const isZeroHex = (h: Hex) => /^0x0*$/.test(h);
