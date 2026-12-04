import { erc20Abi, type Address, type Hex } from "viem";
import { QuantumWallet } from "@sdk/account.js";
import { rootOf, toHex } from "@sdk/qwots.js";
import { entryPointAbi, quantumAccountAbi, quantumHubAbi, quantumStakingAbi, quantumPaymasterAbi, quantumMailboxAbi } from "@sdk/abi.js";
import { publicClient } from "../../lib/clients";
import { keyStore } from "../../lib/keystore";
import { KEYS_PER_TREE } from "../../lib/trees";
import { stakingAddress, tokenAddress, readHubParams, type HubParams } from "../../lib/reads";
import { DEPLOYMENT } from "../../config";
import { EXTERNAL } from "@sdk/addresses.js";

const c = publicClient;

/** Resolves to undefined instead of throwing, so one missing contract does not blank the dashboard. */
const safe = async <T,>(p: Promise<T>): Promise<T | undefined> => {
  try {
    return await p;
  } catch {
    return undefined;
  }
};

export interface AccountData {
  address: Address;
  deployed: boolean;
  epoch: number;
  root?: Hex;
  rootError?: string;
  burned: boolean[];
  reserved: number;
  /** The chain shows one-time keys this browser never reserved: the phrase is in use somewhere else. */
  foreign: boolean;
  next: number;
  keysLeft: number;
  hype: bigint;
  /** The account's deposit at the EntryPoint: refunds of unused gas, spent first on the next op's gas. */
  deposit: bigint;
  gasPrice?: bigint;
  token?: Address;
  tokenBal?: bigint;
  tier?: number;
  opFee?: bigint;
  mailFee?: bigint;
  params?: HubParams | null;
  staking?: Address;
  staked?: bigint;
  earned?: bigint;
  pending?: { amount: bigint; unlockAt: number };
  sponsorEligible?: boolean;
  sponsorLeft?: bigint;
  guardians?: Address[];
  threshold?: number;
  recovery?: { root: Hex; pubSeed: Hex; readyAt: number; id: bigint };
  mailKey?: Hex;
}

/**
 * Mirrors the SDK's private leaf high-water keys: QuantumWallet.leafKey (per tree root, shared by every account
 * from one phrase) and legacyLeafKey (per account, read so an old counter is never lowered).
 */
export const leafStoreKey = (root: Hex) => `qwots:leaf:${root}`;
export const legacyLeafStoreKey = (address: Address, root: Hex) => `qwots:leaf:${address}:${root}`;
const localHighest = (address: Address, root: Hex) =>
  Math.max(Number(keyStore.get(leafStoreKey(root)) ?? -1), Number(keyStore.get(legacyLeafStoreKey(address, root)) ?? -1));

export async function readAccount(w: QuantumWallet): Promise<AccountData> {
  const address = w.address;
  const deployed = await w.isDeployed();
  const epoch = await w.epoch();

  let root: Hex | undefined;
  let rootError: string | undefined;
  try {
    root = toHex(rootOf(await w.currentTree()));
  } catch (e) {
    rootError = (e as Error).message;
  }

  const burned = new Array<boolean>(KEYS_PER_TREE).fill(false);
  let highestOnChain = -1;
  if (deployed && root) {
    const words = await Promise.all(
      Array.from({ length: KEYS_PER_TREE / 256 }, (_, i) =>
        c.readContract({ address, abi: quantumAccountAbi, functionName: "usedBitmap", args: [root!, BigInt(i)] }) as Promise<bigint>,
      ),
    );
    words.forEach((bits, wi) => {
      for (let b = 0; b < 256 && bits > 0n; b++) {
        if ((bits >> BigInt(b)) & 1n) {
          burned[wi * 256 + b] = true;
          highestOnChain = Math.max(highestOnChain, wi * 256 + b);
        }
      }
    });
  }
  const reserved = root ? localHighest(address, root) : -1;
  const next = Math.max(reserved, highestOnChain) + 1;

  const hub = DEPLOYMENT.hub;
  const [hype, deposit, gasPrice, token, staking, params] = await Promise.all([
    c.getBalance({ address }),
    safe(c.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [address] }) as Promise<bigint>),
    safe(c.getGasPrice()),
    safe(tokenAddress()),
    safe(stakingAddress()),
    safe(readHubParams()),
  ]);

  const [tokenBal, tier, opFee, mailFee, staked, earned, pending, sponsorEligible, sponsorLeft, guardians, threshold, recovery, mailKey] =
    await Promise.all([
      token ? safe(c.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [address] })) : undefined,
      hub ? safe(c.readContract({ address: hub, abi: quantumHubAbi, functionName: "tierOf", args: [address] })) : undefined,
      hub ? safe(c.readContract({ address: hub, abi: quantumHubAbi, functionName: "opFeeFor", args: [address] })) : undefined,
      hub ? safe(c.readContract({ address: hub, abi: quantumHubAbi, functionName: "mailFeeFor", args: [address] })) : undefined,
      staking ? safe(c.readContract({ address: staking, abi: quantumStakingAbi, functionName: "stakedOf", args: [address] })) : undefined,
      staking ? safe(c.readContract({ address: staking, abi: quantumStakingAbi, functionName: "earned", args: [address] })) : undefined,
      staking ? safe(c.readContract({ address: staking, abi: quantumStakingAbi, functionName: "pending", args: [address] })) : undefined,
      DEPLOYMENT.paymaster
        ? safe(c.readContract({ address: DEPLOYMENT.paymaster, abi: quantumPaymasterAbi, functionName: "eligible", args: [address] }))
        : undefined,
      DEPLOYMENT.paymaster
        ? safe(c.readContract({ address: DEPLOYMENT.paymaster, abi: quantumPaymasterAbi, functionName: "remainingToday", args: [address] }))
        : undefined,
      deployed ? safe(c.readContract({ address, abi: quantumAccountAbi, functionName: "guardians" })) : undefined,
      deployed ? safe(c.readContract({ address, abi: quantumAccountAbi, functionName: "guardianThreshold" })) : undefined,
      deployed ? safe(c.readContract({ address, abi: quantumAccountAbi, functionName: "recovery" })) : undefined,
      DEPLOYMENT.mailbox
        ? safe(c.readContract({ address: DEPLOYMENT.mailbox, abi: quantumMailboxAbi, functionName: "encapsulationKey", args: [address] }))
        : undefined,
    ]);

  const rec = recovery as readonly [Hex, Hex, bigint, bigint] | undefined;
  const pend = pending as readonly [bigint, bigint] | undefined;
  return {
    address,
    deployed,
    epoch,
    root,
    rootError,
    burned,
    reserved,
    foreign: highestOnChain > reserved,
    next,
    keysLeft: Math.max(0, KEYS_PER_TREE - next),
    hype,
    deposit: deposit ?? 0n,
    gasPrice,
    token,
    tokenBal: tokenBal as bigint | undefined,
    tier: tier === undefined ? undefined : Number(tier),
    opFee: opFee as bigint | undefined,
    mailFee: mailFee as bigint | undefined,
    params,
    staking,
    staked: staked as bigint | undefined,
    earned: earned as bigint | undefined,
    pending: pend ? { amount: BigInt(pend[0]), unlockAt: Number(pend[1]) } : undefined,
    sponsorEligible: sponsorEligible as boolean | undefined,
    sponsorLeft: sponsorLeft as bigint | undefined,
    guardians: guardians as Address[] | undefined,
    threshold: threshold === undefined ? undefined : Number(threshold),
    recovery: rec && !/^0x0*$/.test(rec[0]) ? { root: rec[0], pubSeed: rec[1], readyAt: Number(rec[2]), id: BigInt(rec[3]) } : undefined,
    mailKey: mailKey as Hex | undefined,
  };
}
