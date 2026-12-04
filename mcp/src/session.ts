/**
 * The agent's session key: a QWOTS tree derived from a SESSION phrase (never the owner's phrase).
 *
 *   sessionTree = generateTree(sessionMaster(masterFromMnemonic(sessionPhrase), "mcp-agent"), epoch 0, height)
 *
 * The extra `sessionMaster` label separates domains: if someone imported the session phrase into a wallet app as
 * an owner phrase, that wallet's account tree would be a different tree, so no one-time key is shared between
 * the two uses.
 *
 * Signing reserves the next leaf as max(local high-water mark, highest leaf burned on-chain) + 1 and persists it
 * before the signature is computed (like QuantumWallet.reserveLeaf; the SDK's SessionSigner only counts locally).
 */
import { join } from "node:path";
import type { Address, Hex, PublicClient } from "viem";
import { masterFromMnemonic, sessionMaster } from "../../sdk/src/seed.js";
import {
  generateTree,
  deriveSeeds,
  rootOf,
  sessionSignature,
  exportLeaves,
  importLeaves,
  fromHex,
  toHex,
  type TreeKeys,
} from "../../sdk/src/qwots.js";
import { quantumAccountAbi, entryPointAbi } from "../../sdk/src/abi.js";
import { EXTERNAL } from "../../sdk/src/addresses.js";
import { computeUserOpHash, type UserOp } from "../../sdk/src/account.js";
import { FileKeyStore, ProcessLock } from "./state.js";

export const SESSION_LABEL = "mcp-agent";

export function sessionTreeFromPhrase(
  phrase: string,
  height: number,
  cache?: FileKeyStore,
  onProgress?: (d: number, t: number) => void,
): TreeKeys {
  const master = sessionMaster(masterFromMnemonic(phrase), SESSION_LABEL);
  // Cache only public values (the leaves), keyed by the public seed.
  const key = `tree:${toHex(deriveSeeds(master, 0).pubSeed)}:${height}`;
  const cached = cache?.get(key);
  const t = generateTree(master, 0, height, { leaves: cached ? importLeaves(cached) : undefined, onProgress });
  if (cache && !cached) cache.set(key, exportLeaves(t));
  return t;
}

export interface OnchainSession {
  pubSeed: Hex;
  validUntil: number;
  maxValuePerCall: bigint;
  active: boolean;
  maxTotalValue: bigint;
  spentValue: bigint;
}

/**
 * A session signs only while it is active AND was added in the account's current epoch: `rotateKey` and guardian
 * recovery bump the epoch and so revoke every older session. `active` here reflects both.
 */
export async function readSession(client: PublicClient, account: Address, root: Hex): Promise<OnchainSession> {
  const [r, addedIn, epoch] = await Promise.all([
    client.readContract({ address: account, abi: quantumAccountAbi, functionName: "sessions", args: [root] }) as Promise<
      readonly [Hex, number, bigint, boolean, bigint, bigint]
    >,
    client.readContract({ address: account, abi: quantumAccountAbi, functionName: "sessionEpoch", args: [root] }) as Promise<bigint>,
    client.readContract({ address: account, abi: quantumAccountAbi, functionName: "epoch" }) as Promise<bigint>,
  ]);
  return {
    pubSeed: r[0],
    validUntil: Number(r[1]),
    maxValuePerCall: r[2],
    active: r[3] && addedIn === epoch,
    maxTotalValue: r[4],
    spentValue: r[5],
  };
}

export async function isSessionTarget(client: PublicClient, account: Address, root: Hex, target: Address) {
  return (await client.readContract({
    address: account,
    abi: quantumAccountAbi,
    functionName: "sessionTarget",
    args: [root, target],
  })) as boolean;
}

/** Highest leaf of `root` burned on-chain in `account`, or -1. */
export async function highestUsedOnChain(client: PublicClient, account: Address, root: Hex, height: number) {
  const code = await client.getCode({ address: account });
  if (!code || code === "0x") return -1;
  const words = Math.ceil((1 << height) / 256);
  for (let w = words - 1; w >= 0; w--) {
    const bits = (await client.readContract({
      address: account,
      abi: quantumAccountAbi,
      functionName: "usedBitmap",
      args: [root, BigInt(w)],
    })) as bigint;
    if (bits !== 0n) return w * 256 + bits.toString(2).length - 1;
  }
  return -1;
}

export class SessionKey {
  readonly root: Hex;
  readonly pubSeed: Hex;
  private readonly lock: ProcessLock;

  constructor(
    readonly tree: TreeKeys,
    readonly account: Address,
    private readonly client: PublicClient,
    private readonly store: FileKeyStore,
    stateDir: string,
  ) {
    this.root = toHex(rootOf(tree));
    this.pubSeed = toHex(tree.pubSeed);
    this.lock = new ProcessLock(join(stateDir, `session-${this.root.slice(2, 18)}.lock`));
  }

  /** Keyed by the tree root alone: one session tree added to two accounts must never sign a leaf twice. */
  private get leafKey() {
    return `leaf:${this.root}`;
  }

  /** Pre-fix per-account key, still read so an existing counter is never lowered. */
  private get legacyLeafKey() {
    return `leaf:${this.account.toLowerCase()}:${this.root}`;
  }

  async leavesUsed(): Promise<number> {
    const local = Math.max(Number(this.store.get(this.leafKey) ?? -1), Number(this.store.get(this.legacyLeafKey) ?? -1));
    const chain = await highestUsedOnChain(this.client, this.account, this.root, this.tree.height);
    return Math.max(local, chain) + 1;
  }

  async keysLeft(): Promise<number> {
    return (1 << this.tree.height) - (await this.leavesUsed());
  }

  /** Reserves the next one-time key and persists the reservation BEFORE any signing happens. */
  async reserveLeaf(): Promise<number> {
    this.lock.acquire();
    const next = await this.leavesUsed();
    if (next >= 1 << this.tree.height) throw new Error("session key tree exhausted: ask the owner for a new session");
    this.store.set(this.leafKey, String(next));
    return next;
  }

  /**
   * Computed locally from the operation and the configured chain, never taken from the RPC: a dishonest RPC could
   * otherwise make the session key sign an operation the agent never built. The EntryPoint's answer must agree.
   */
  async userOpHash(op: UserOp): Promise<Hex> {
    const chainId = this.client.chain?.id;
    if (!chainId) throw new Error("the client must be configured with its chain");
    const local = computeUserOpHash(op, chainId);
    const remote = (await this.client.readContract({
      address: EXTERNAL.entryPoint,
      abi: entryPointAbi,
      functionName: "getUserOpHash",
      args: [op],
    })) as Hex;
    if (remote.toLowerCase() !== local.toLowerCase()) throw new Error("the RPC returned a different operation hash than this operation has: not signing");
    return local;
  }

  /** Signs with kind = 1 (session). Burns one leaf locally even if the op never lands. */
  async sign(op: UserOp): Promise<{ op: UserOp; leaf: number; userOpHash: Hex }> {
    const userOpHash = await this.userOpHash(op);
    const leaf = await this.reserveLeaf();
    return { op: { ...op, signature: toHex(sessionSignature(this.tree, leaf, fromHex(userOpHash))) }, leaf, userOpHash };
  }

  release() {
    this.lock.release();
  }
}
