/** Read-only tools. None of these needs a key; they read Elysium state, the Montra API and the relayer. */
import { formatEther, formatUnits, parseEther, parseUnits, getAddress, getAbiItem, type Address, type Hex, type PublicClient } from "viem";
import {
  quantumAccountAbi,
  quantumAccountFactoryAbi,
  quantumHubAbi,
  quantumCanaryAbi,
  quantumStakingAbi,
  feeCollectorAbi,
  entryPointAbi,
} from "../../sdk/src/abi.js";
import { EXTERNAL } from "../../sdk/src/addresses.js";
import { CANARY_ADDRESS, deriveCanary } from "../../sdk/src/canary.js";
import { checkExposure, verdict, SCAN_CHAINS } from "../../sdk/src/scanner.js";
import type { Config } from "./config.js";
import type { DeploymentFile, TokenDeploymentFile } from "./chain.js";
import { apiToken, apiHolders, erc20Meta, poolIdOf, quoteSwap, HOOK } from "./montra.js";
import { readSession, highestUsedOnChain } from "./session.js";

const ZERO32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
const hookAbi = [
  { type: "function", name: "pendingCreator", stateMutability: "view", inputs: [{ name: "poolId", type: "bytes32" }], outputs: [{ type: "uint256" }] },
] as const;

export class Reads {
  constructor(
    readonly cfg: Config,
    readonly client: PublicClient,
    readonly dep: DeploymentFile,
    readonly tok?: TokenDeploymentFile,
  ) {}

  private read<T = any>(address: Address, abi: any, functionName: string, args: readonly unknown[] = []): Promise<T> {
    return this.client.readContract({ address, abi, functionName, args } as any) as Promise<T>;
  }

  async canary() {
    const c = this.dep.canary;
    const addr = (this.dep.canaryAddress ?? CANARY_ADDRESS) as Address;
    const [bounty, floor, triggered, triggeredAt, qday, hubQday, bal, onchainAddr] = await Promise.all([
      this.read<bigint>(c, quantumCanaryAbi, "bounty"),
      this.read<bigint>(c, quantumCanaryAbi, "floor"),
      this.read<boolean>(c, quantumCanaryAbi, "triggered"),
      this.read<bigint>(c, quantumCanaryAbi, "triggeredAt"),
      this.read<boolean>(c, quantumCanaryAbi, "isQDay"),
      this.read<boolean>(this.dep.hub, quantumHubAbi, "isQDay"),
      this.client.getBalance({ address: addr }),
      this.read<Address>(c, quantumCanaryAbi, "canary"),
    ]);
    const derived = deriveCanary().address;
    return {
      canaryContract: c,
      canaryAddress: addr,
      derivedLocally: getAddress(derived),
      derivationMatches: getAddress(derived) === getAddress(onchainAddr),
      balanceHype: formatEther(bal),
      floorHype: formatEther(floor),
      bountyHype: formatEther(bounty),
      qDay: qday || hubQday,
      triggered,
      triggeredAt: triggeredAt ? new Date(Number(triggeredAt) * 1000).toISOString() : null,
      meaning:
        "The canary is a secp256k1 address whose private key nobody knows. If its balance ever drops below the floor, " +
        "someone broke secp256k1: anyone may call trigger() to claim the bounty and switch the system into Q-Day mode.",
    };
  }

  async exposure(address: Address) {
    const chains = SCAN_CHAINS.map((c) => (c.key === "elysium" ? { ...c, rpc: this.cfg.rpcUrl } : c));
    const res = await checkExposure(getAddress(address), chains);
    return {
      address: getAddress(address),
      verdict: verdict(res),
      chains: res.map((r) => ({ ...r, balance: formatEther(r.balance) })),
      legend: {
        exposed: "the address has sent a transaction, so its public key is on-chain (a quantum computer could derive the key)",
        hidden: "never sent: the public key is still hidden behind keccak256",
        contract: "a contract (e.g. a Quantum Account): no EC key controls it directly",
        delegated: "EIP-7702 delegated EOA: still a plain EC key underneath",
      },
    };
  }

  async tokenInfo(token: Address) {
    token = getAddress(token);
    const [meta, api] = await Promise.all([erc20Meta(this.client, token), apiToken(token)]);
    const poolId = poolIdOf(token);
    let spot: string | null = null;
    try {
      const out = await quoteSwap(this.client, token, "buy", 10n ** 16n);
      spot = `${formatUnits(out * 100n, meta.decimals)} ${meta.symbol} per HYPE (quoted on 0.01 HYPE, after fees)`;
    } catch {}
    return {
      token,
      name: meta.name,
      symbol: meta.symbol,
      decimals: meta.decimals,
      totalSupply: formatUnits(meta.totalSupply, meta.decimals),
      standardHypePoolId: poolId,
      onchainSpot: spot,
      montra: api && !api.apiError
        ? {
            listed: true,
            quote: api.quote?.symbol,
            hypePair: api.quote?.native === true,
            poolIdMatches: api.poolId ? api.poolId.toLowerCase() === poolId.toLowerCase() : null,
            price: api.price,
            priceUsd: api.priceUsd,
            marketCapUsd: api.marketCapUsd,
            volume24hUsd: api.volume24hUsd,
            change24hPct: api.change24hPct,
            holders: api.holders,
            swaps: api.swaps,
            creator: api.creator,
            launchedAt: api.launchedAt ? new Date(api.launchedAt).toISOString() : null,
            graduation: api.graduation,
          }
        : { listed: false, note: api?.apiError ?? "not in the Montra API (e.g. a token only on a local fork)" },
    };
  }

  async quote(token: Address, side: "buy" | "sell", amount: string, holder?: Address) {
    token = getAddress(token);
    const meta = await erc20Meta(this.client, token);
    const amountIn = side === "buy" ? parseEther(amount) : parseUnits(amount, meta.decimals);
    const who = side === "sell" ? (holder ?? this.cfg.account) : undefined;
    if (side === "sell" && !who) throw new Error("a sell quote needs a holder address that owns the tokens (or a configured account)");
    const out = await quoteSwap(this.client, token, side, amountIn, who);
    return {
      token,
      symbol: meta.symbol,
      side,
      amountIn: side === "buy" ? `${amount} HYPE` : `${amount} ${meta.symbol}`,
      amountOut: side === "buy" ? `${formatUnits(out, meta.decimals)} ${meta.symbol}` : `${formatEther(out)} HYPE`,
      amountOutRaw: out.toString(),
      method: "exact: the real Montra LaunchRouter swap run in an eth_call (state override), fees and price impact included",
      holder: who ?? null,
    };
  }

  async holders(token: Address, limit: number) {
    const j = await apiHolders(getAddress(token), limit);
    if (!j) return { token, listed: false, holders: [] };
    return { token, ...j };
  }

  async accountInfo(address?: Address) {
    if (!address && !this.cfg.account) throw new Error("give an address (no account is configured)");
    const a = getAddress((address ?? this.cfg.account)!);
    const [isAccount, bal, code, tier, staked, opFee, deposit] = await Promise.all([
      this.read<boolean>(this.dep.factory, quantumAccountFactoryAbi, "isAccount", [a]),
      this.client.getBalance({ address: a }),
      this.client.getCode({ address: a }),
      this.read<number>(this.dep.hub, quantumHubAbi, "tierOf", [a]),
      this.read<bigint>(this.dep.hub, quantumHubAbi, "stakedOf", [a]),
      this.read<bigint>(this.dep.hub, quantumHubAbi, "opFeeFor", [a]),
      this.read<bigint>(EXTERNAL.entryPoint, entryPointAbi, "balanceOf", [a]),
    ]);
    const deployed = !!code && code !== "0x";
    const out: Record<string, unknown> = {
      address: a,
      isQuantumAccount: isAccount,
      deployed,
      balanceHype: formatEther(bal),
      entryPointDepositHype: formatEther(deposit),
      tier: Number(tier),
      stakedTokens: formatEther(staked),
      opFeeHype: formatEther(opFee),
    };
    if (!deployed || !isAccount) return out;
    const [root, epoch, guardians, threshold] = await Promise.all([
      this.read<Hex>(a, quantumAccountAbi, "root"),
      this.read<bigint>(a, quantumAccountAbi, "epoch"),
      this.read<Address[]>(a, quantumAccountAbi, "guardians"),
      this.read<number>(a, quantumAccountAbi, "guardianThreshold"),
    ]);
    const used = (await highestUsedOnChain(this.client, a, root, 10)) + 1;
    Object.assign(out, {
      epoch: Number(epoch),
      masterRoot: root,
      masterKeysLeft: `${1024 - used} of 1024 (assumes the default tree height 10; rotate before it runs out)`,
      guardians,
      guardianThreshold: Number(threshold),
    });
    try {
      const logs = await this.client.getLogs({
        address: a,
        event: getAbiItem({ abi: quantumAccountAbi, name: "SessionAdded" }) as any,
        fromBlock: this.cfg.logsFromBlock,
        toBlock: "latest",
      });
      const now = Number((await this.client.getBlock()).timestamp);
      const sessions = [];
      for (const l of logs as any[]) {
        const sRoot = l.args.sessionRoot as Hex;
        const s = await readSession(this.client, a, sRoot);
        sessions.push({
          sessionRoot: sRoot,
          active: s.active,
          expired: s.validUntil !== 0 && now > s.validUntil,
          validUntil: s.validUntil ? new Date(s.validUntil * 1000).toISOString() : "never",
          maxValuePerCallHype: formatEther(s.maxValuePerCall),
          maxTotalValueHype: formatEther(s.maxTotalValue),
          spentHype: formatEther(s.spentValue),
          targets: l.args.targets,
          addedInBlock: l.blockNumber?.toString(),
        });
      }
      out.sessions = sessions;
    } catch (e) {
      out.sessions = `could not scan SessionAdded logs (${(e as Error).message.split("\n")[0]}); set logsFromBlock to narrow the range`;
    }
    return out;
  }

  async flywheel() {
    const fc = this.dep.feeCollector;
    const names = [
      "totalMontraClaimed",
      "totalHypeSpent",
      "totalBurned",
      "totalToStakers",
      "totalToCanary",
      "totalToOps",
      "buybackReserve",
      "distributable",
      "maxBuybackIn",
    ] as const;
    const vals = await Promise.all(names.map((n) => this.read<bigint>(fc, feeCollectorAbi, n)));
    const [stakersBps, canaryBps, opsBps, lastBuyback, poolId, bal, utilityToken, staking, params] = await Promise.all([
      this.read<number>(fc, feeCollectorAbi, "stakersBps"),
      this.read<number>(fc, feeCollectorAbi, "canaryBps"),
      this.read<number>(fc, feeCollectorAbi, "opsBps"),
      this.read<bigint>(fc, feeCollectorAbi, "lastBuyback"),
      this.read<Hex>(fc, feeCollectorAbi, "buybackPoolId"),
      this.client.getBalance({ address: fc }),
      this.read<Address>(this.dep.hub, quantumHubAbi, "utilityToken"),
      this.read<Address>(this.dep.hub, quantumHubAbi, "staking"),
      this.read<readonly bigint[]>(this.dep.hub, quantumHubAbi, "params"),
    ]);
    const out: Record<string, unknown> = {
      feeCollector: fc,
      balanceHype: formatEther(bal),
      ...Object.fromEntries(names.map((n, i) => [n.includes("Burned") ? `${n}Tokens` : `${n}Hype`, formatEther(vals[i])])),
      split: { buybackBps: 10_000 - stakersBps - canaryBps - opsBps, stakersBps, canaryBps, opsBps },
      lastBuyback: lastBuyback ? new Date(Number(lastBuyback) * 1000).toISOString() : null,
      buybackPoolId: poolId === ZERO32 ? null : poolId,
      hub: {
        utilityToken: /^0x0+$/.test(utilityToken) ? null : utilityToken,
        staking: /^0x0+$/.test(staking) ? null : staking,
        opFeeHype: formatEther(params[0]),
        mailFeeHype: formatEther(params[1]),
        tierThresholdsTokens: { tier1: formatEther(params[3]), tier2: formatEther(params[4]), tier3: formatEther(params[5]) },
      },
    };
    if (!/^0x0+$/.test(staking)) {
      const [totalStaked, totalRewards] = await Promise.all([
        this.read<bigint>(staking, quantumStakingAbi, "totalStaked"),
        this.read<bigint>(staking, quantumStakingAbi, "totalRewards"),
      ]);
      out.staking = { totalStakedTokens: formatEther(totalStaked), totalRewardsHype: formatEther(totalRewards) };
    }
    if (poolId !== ZERO32) {
      try {
        out.pendingCreatorFeesHype = formatEther(await this.read<bigint>(HOOK, hookAbi, "pendingCreator", [poolId]));
      } catch {}
    } else {
      out.note = "The project token is not launched yet: no buyback pool, no staking.";
    }
    return out;
  }

  async relayerHealth() {
    const url = `${this.cfg.relayerUrl.replace(/\/$/, "")}/v1/health`;
    const t0 = Date.now();
    const r = await fetch(url);
    const j = await r.json().catch(() => null);
    return { url, httpStatus: r.status, latencyMs: Date.now() - t0, ...(j ?? {}) };
  }
}
