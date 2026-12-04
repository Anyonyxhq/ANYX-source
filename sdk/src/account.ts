/**
 * QuantumWallet: a zero-ECDSA ERC-4337 account driven by QWOTS one-time keys.
 *
 * One-time-key safety. A WOTS key that signs two different messages leaks enough to forge. So:
 *  - a leaf is reserved and PERSISTED before anything is signed (never reused, even if the op never lands);
 *  - the next leaf is max(local high-water mark, highest leaf burned on-chain) + 1;
 *  - re-sending the SAME signed op is safe; changing anything (gas, calldata) needs a new leaf.
 * Use one device per account at a time, or give each device its own session tree.
 */
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  encodeFunctionData,
  decodeFunctionData,
  pad,
  toHex as vToHex,
  numberToHex,
  concatHex,
  getAddress,
  encodeAbiParameters,
  keccak256,
} from "viem";
import { quantumAccountAbi, quantumAccountFactoryAbi, quantumHubAbi, entryPointAbi } from "./abi.js";
import { EXTERNAL, type Deployment } from "./addresses.js";
import { HEIR_EPOCH_BASE } from "./extras.js";
import {
  type TreeKeys,
  generateTree,
  deriveSeeds,
  rootOf,
  accountSignature,
  sessionSignature,
  exportLeaves,
  importLeaves,
  fromHex,
  toHex,
  DEFAULT_HEIGHT,
} from "./qwots.js";

export interface UserOp {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
}

export interface Call {
  target: Address;
  value: bigint;
  data: Hex;
}

export interface KeyStore {
  get(key: string): string | null | Promise<string | null>;
  set(key: string, value: string): void | Promise<void>;
}

export class MemoryStore implements KeyStore {
  private m = new Map<string, string>();
  get(k: string) {
    return this.m.get(k) ?? null;
  }
  set(k: string, v: string) {
    this.m.set(k, v);
  }
}

export interface WalletOptions {
  client: PublicClient;
  deployment: Pick<Deployment, "factory" | "paymaster">;
  store?: KeyStore;
  height?: number;
  /**
   * Extra accounts from the same phrase. They share one-time keys, so every wallet built from the phrase MUST use
   * the same `store` (the leaf counter is per tree root, across accounts), or two accounts can sign one leaf twice.
   */
  salt?: bigint;
  onProgress?: (done: number, total: number) => void;
  /**
   * Runs `fn` exclusively across every tab or process that shares `store` (in a browser: navigator.locks). Leaf
   * reservation is read-modify-write, so without it two tabs could reserve the same one-time key.
   */
  lock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * The phrase was generated just now, by this device, into this `store`: nothing can have signed with it, so the
   * first key is key 0. Leave it unset for imported or restored phrases; those start past a safety gap.
   */
  newPhrase?: boolean;
}

/**
 * One-time keys skipped when this store cannot know which keys were already signed with: the chain shows signatures
 * it never made (another device or browser holds the phrase), or it has no record of the tree at all (the words
 * were imported, restored, or the browser's storage was cleared). Signed operations that never landed are invisible
 * on chain; jumping past them means this device never signs one of those keys a second time.
 */
export const FOREIGN_GAP = 32;

/**
 * The ERC-4337 v0.7 user operation hash, computed locally: keccak256(abi.encode(keccak256(packed fields), entryPoint,
 * chainId)). Signing a hash returned by an RPC would let a dishonest RPC choose what a one-time key signs.
 */
export function computeUserOpHash(op: UserOp, chainId: number | bigint, entryPoint: Address = EXTERNAL.entryPoint): Hex {
  const packed = keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [op.sender, op.nonce, keccak256(op.initCode), keccak256(op.callData), op.accountGasLimits, op.preVerificationGas, op.gasFees, keccak256(op.paymasterAndData)],
    ),
  );
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "address" }, { type: "uint256" }], [packed, entryPoint, BigInt(chainId)]));
}

/** Serializes async sections inside one process: the default when no cross-process lock is given. */
export function localLock(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** Options for `QuantumWallet.attach`. */
export interface AttachOptions extends WalletOptions {
  /** How many reserved heir trees to try: epochs HEIR_EPOCH_BASE + 0 … + heirTrees − 1 of the master. Default 4. */
  heirTrees?: number;
}

export const encodeExecute = (target: Address, value: bigint, data: Hex = "0x"): Hex =>
  encodeFunctionData({ abi: quantumAccountAbi, functionName: "execute", args: [target, value, data] });

export const encodeBatch = (calls: Call[]): Hex =>
  encodeFunctionData({ abi: quantumAccountAbi, functionName: "executeBatch", args: [calls] });

const packGas = (hi: bigint, lo: bigint): Hex => pad(numberToHex((hi << 128n) | lo), { size: 32 });

const GAS_MASK = (1n << 128n) - 1n;

/** The most the EntryPoint can charge an op for gas: every gas limit at maxFeePerGas (EntryPoint v0.7). */
export function maxPrefund(op: UserOp): bigint {
  const limits = BigInt(op.accountGasLimits);
  return ((limits >> 128n) + (limits & GAS_MASK) + op.preVerificationGas) * (BigInt(op.gasFees) & GAS_MASK);
}

/** HYPE an op's call sends out of the account (execute / executeBatch), not counting gas or the protocol fee. */
export function callValue(callData: Hex): bigint {
  try {
    const d = decodeFunctionData({ abi: quantumAccountAbi, data: callData });
    if (d.functionName === "execute") return (d.args as readonly [Address, bigint, Hex])[1];
    if (d.functionName === "executeBatch") return (d.args as readonly [readonly Call[]])[0].reduce((a, x) => a + x.value, 0n);
  } catch {
    /* not an account call */
  }
  return 0n;
}

/** What an op needs from the account, and what the account has. */
export interface Funds {
  balance: bigint;
  /** The account's deposit at the EntryPoint (refunds of unused gas from earlier ops land here). */
  deposit: bigint;
  /** Gas the account must prefund: maxPrefund, or 0 when a paymaster pays. */
  prefund: bigint;
  /** Part of the prefund the deposit cannot cover, pulled from the balance before the call runs. */
  shortfall: bigint;
  fee: bigint;
  value: bigint;
  /** shortfall + fee + value: what the balance must hold. */
  needed: bigint;
  ok: boolean;
}

/**
 * The EntryPoint takes an op's whole max prefund from the account's deposit first and pulls the shortfall from its
 * balance BEFORE the call runs; the call then pays the protocol fee and its own value from what is left. An op that
 * passes validation but cannot pay all three reverts after a one-time key is already burned.
 */
export function fundsFor(op: UserOp, balance: bigint, deposit: bigint, fee: bigint): Funds {
  const prefund = op.paymasterAndData && op.paymasterAndData !== "0x" ? 0n : maxPrefund(op);
  const shortfall = deposit >= prefund ? 0n : prefund - deposit;
  const value = callValue(op.callData);
  const needed = shortfall + fee + value;
  return { balance, deposit, prefund, shortfall, fee, value, needed, ok: balance >= needed };
}

export class QuantumWallet {
  private trees = new Map<number, TreeKeys>();
  /**
   * Set only by `attach`: on-chain epoch `onchain` is the master's epoch `master`, and later rotations follow on
   * (on-chain epoch e uses master epoch master + e − onchain). Unset, on-chain epoch e is master epoch e.
   */
  private epochMap?: { onchain: number; master: number };

  private constructor(
    private readonly master: Uint8Array,
    private readonly opts: WalletOptions,
    readonly genesis: TreeKeys,
    readonly address: Address,
  ) {}

  get store(): KeyStore {
    return this.opts.store ?? (this.opts.store = new MemoryStore());
  }

  static async create(master: Uint8Array, opts: WalletOptions): Promise<QuantumWallet> {
    const height = opts.height ?? DEFAULT_HEIGHT;
    const store = opts.store ?? new MemoryStore();
    opts.store = store;
    const genesis = await loadTree(master, 0, height, store, opts.onProgress);
    const address = (await opts.client.readContract({
      address: opts.deployment.factory,
      abi: quantumAccountFactoryAbi,
      functionName: "getAddress",
      args: [toHex(rootOf(genesis)), toHex(genesis.pubSeed), opts.salt ?? 0n],
    })) as Address;
    const w = new QuantumWallet(master, opts, genesis, getAddress(address));
    w.trees.set(0, genesis);
    // "-1" is a record of "no key signed yet", which only this device can vouch for
    if (opts.newPhrase && !(await w.hasLocalRecord(genesis))) await store.set(w.leafKey(genesis), "-1");
    return w;
  }

  /**
   * Drives an EXISTING account at `address` whose current key is one of this master's reserved heir trees, such as
   * an account inherited through QuantumInheritance (see `heirTree` in extras.ts). Reads the on-chain `root()` and
   * `epoch()` and tries heir trees 0 … `heirTrees` − 1 until one matches. Every other method then works as usual;
   * `rotationCallData` moves on to the next heir tree. `genesis` is the matched tree (no initCode: the account
   * must already be deployed).
   */
  static async attach(master: Uint8Array, address: Address, opts: AttachOptions): Promise<QuantumWallet> {
    const height = opts.height ?? DEFAULT_HEIGHT;
    const store = opts.store ?? new MemoryStore();
    opts.store = store;
    const addr = getAddress(address);
    const code = await opts.client.getCode({ address: addr });
    if (!code || code === "0x") throw new Error(`No account is deployed at ${addr}`);
    const [onchainRoot, onchainEpoch] = await Promise.all([
      opts.client.readContract({ address: addr, abi: quantumAccountAbi, functionName: "root" }) as Promise<Hex>,
      opts.client.readContract({ address: addr, abi: quantumAccountAbi, functionName: "epoch" }) as Promise<bigint>,
    ]);
    const n = opts.heirTrees ?? 4;
    for (let i = 0; i < n; i++) {
      const t = await loadTree(master, HEIR_EPOCH_BASE + i, height, store, opts.onProgress);
      if (toHex(rootOf(t)).toLowerCase() === onchainRoot.toLowerCase()) {
        const w = new QuantumWallet(master, opts, t, addr);
        w.epochMap = { onchain: Number(onchainEpoch), master: HEIR_EPOCH_BASE + i };
        w.trees.set(Number(onchainEpoch), t);
        return w;
      }
    }
    throw new Error(`This phrase does not control ${addr}: none of its first ${n} heir key trees matches the account's current key`);
  }

  /** The master epoch that backs on-chain epoch `e`. */
  private masterEpoch(e: number): number {
    return this.epochMap ? this.epochMap.master + (e - this.epochMap.onchain) : e;
  }

  async isDeployed(): Promise<boolean> {
    const code = await this.opts.client.getCode({ address: this.address });
    return !!code && code !== "0x";
  }

  async epoch(): Promise<number> {
    if (!(await this.isDeployed())) return 0;
    return Number(
      await this.opts.client.readContract({ address: this.address, abi: quantumAccountAbi, functionName: "epoch" }),
    );
  }

  async tree(epoch: number): Promise<TreeKeys> {
    let t = this.trees.get(epoch);
    if (!t) {
      t = await loadTree(this.master, this.masterEpoch(epoch), this.genesis.height, this.store, this.opts.onProgress);
      this.trees.set(epoch, t);
    }
    return t;
  }

  /** The tree that currently controls the account (checked against the on-chain root). */
  async currentTree(): Promise<TreeKeys> {
    const e = await this.epoch();
    const t = await this.tree(e);
    if (await this.isDeployed()) {
      const onchain = (await this.opts.client.readContract({
        address: this.address,
        abi: quantumAccountAbi,
        functionName: "root",
      })) as Hex;
      if (onchain.toLowerCase() !== toHex(rootOf(t)).toLowerCase()) {
        throw new Error("This phrase does not control the account's current key (recovered by guardians?)");
      }
    }
    return t;
  }

  /** Highest leaf burned on-chain for `t`, or -1. */
  async highestUsedOnChain(t: TreeKeys): Promise<number> {
    if (!(await this.isDeployed())) return -1;
    const words = Math.ceil((1 << t.height) / 256);
    const root = toHex(rootOf(t));
    for (let w = words - 1; w >= 0; w--) {
      const bits = (await this.opts.client.readContract({
        address: this.address,
        abi: quantumAccountAbi,
        functionName: "usedBitmap",
        args: [root, BigInt(w)],
      })) as bigint;
      if (bits !== 0n) return w * 256 + bits.toString(2).length - 1;
    }
    return -1;
  }

  /**
   * The used-leaf counter is keyed by the tree root alone, NOT by account address: several accounts can be built
   * from the same phrase (different `salt`), and each keeps its own on-chain bitmap. A per-account counter would
   * restart at leaf 0 for the second account and sign the same one-time keys twice, which leaks enough to forge.
   */
  private leafKey(t: TreeKeys) {
    return `qwots:leaf:${toHex(rootOf(t))}`;
  }

  /** The pre-fix per-account key, still read so an existing counter is never lowered. */
  private legacyLeafKey(t: TreeKeys) {
    return `qwots:leaf:${this.address}:${toHex(rootOf(t))}`;
  }

  /** Whether this store has ever reserved a key of `t` (a missing record means it cannot know what was signed). */
  private async hasLocalRecord(t: TreeKeys): Promise<boolean> {
    const [now, legacy] = await Promise.all([this.store.get(this.leafKey(t)), this.store.get(this.legacyLeafKey(t))]);
    return now != null || legacy != null;
  }

  private async localHighest(t: TreeKeys): Promise<number> {
    const [now, legacy] = await Promise.all([this.store.get(this.leafKey(t)), this.store.get(this.legacyLeafKey(t))]);
    return Math.max(Number(now ?? -1), Number(legacy ?? -1));
  }

  /**
   * Reserves the next one-time key and persists the reservation BEFORE any signing happens: from then on the key
   * counts as spent, even if the operation is dropped or reverts. Serialized with `opts.lock`.
   */
  async reserveLeaf(t: TreeKeys): Promise<number> {
    const run = async () => {
      // The chain is read first, so the local read-modify-write below has no network wait inside it.
      const chain = await this.highestUsedOnChain(t);
      const known = await this.hasLocalRecord(t);
      const local = await this.localHighest(t);
      const size = 1 << t.height;
      let next = Math.max(local, chain) + 1;
      // This store did not make every signature of this tree (another device signs with it, or this store has no
      // record of it: imported, restored or cleared). Skip the keys that may be signed but unlanded. Near the end of
      // the tree the jump stops at its last key, the one furthest from them, so the wallet can still sign a rotation.
      if (!known || chain > local) next = Math.max(next, Math.min(next + FOREIGN_GAP, size - 1));
      if (next >= size) throw new Error("Key tree exhausted: rotate to the next epoch");
      await this.store.set(this.leafKey(t), String(next));
      return next;
    };
    return (this.opts.lock ?? this.inProcess)(run);
  }
  private readonly inProcess = localLock();

  async keysLeft(): Promise<number> {
    const t = await this.currentTree();
    const local = await this.localHighest(t);
    const used = Math.max(local, await this.highestUsedOnChain(t)) + 1;
    return (1 << t.height) - used;
  }

  initCode(): Hex {
    return concatHex([
      this.opts.deployment.factory,
      encodeFunctionData({
        abi: quantumAccountFactoryAbi,
        functionName: "createAccount",
        args: [toHex(rootOf(this.genesis)), toHex(this.genesis.pubSeed), this.opts.salt ?? 0n],
      }),
    ]);
  }

  /** Builds an unsigned UserOperation. `sponsored` uses the QuantumPaymaster (tier-3 stakers). */
  async buildOp(callData: Hex, o: { sponsored?: boolean; callGas?: bigint } = {}): Promise<UserOp> {
    const c = this.opts.client;
    const deployed = await this.isDeployed();
    const nonce = (await c.readContract({
      address: EXTERNAL.entryPoint,
      abi: entryPointAbi,
      functionName: "getNonce",
      args: [this.address, 0n],
    })) as bigint;
    let callGas = o.callGas ?? 1_500_000n;
    if (!o.callGas && deployed) {
      try {
        const est = await c.estimateGas({ account: EXTERNAL.entryPoint, to: this.address, data: callData });
        callGas = (est * 13n) / 10n + 50_000n;
      } catch {
        /* keep default; the op will tell */
      }
    }
    const verifGas = deployed ? 450_000n : 900_000n;
    const base = await c.getGasPrice();
    const maxFee = base * 2n;
    return {
      sender: this.address,
      nonce,
      initCode: deployed ? "0x" : this.initCode(),
      callData,
      accountGasLimits: packGas(verifGas, callGas),
      preVerificationGas: 150_000n,
      gasFees: packGas(0n, maxFee),
      paymasterAndData: o.sponsored
        ? concatHex([this.opts.deployment.paymaster, pad(vToHex(300_000n), { size: 16 }), pad(vToHex(120_000n), { size: 16 })])
        : "0x",
      signature: "0x",
    };
  }

  /**
   * Builds an op that empties the account to `to`. Unused gas from earlier ops is refunded by the EntryPoint
   * into the account's deposit there, not its balance, so a sweep must withdraw both. This op's own gas is paid
   * from the deposit; its unused part is refunded there again and stays behind as dust.
   */
  async buildSweep(to: Address): Promise<UserOp> {
    const c = this.opts.client;
    const draft = await this.buildOp(encodeBatch([]), { callGas: 150_000n });
    const prefund = maxPrefund(draft);
    const [bal, dep, fee] = await Promise.all([
      c.getBalance({ address: this.address }),
      c.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [this.address] }) as Promise<bigint>,
      c
        .readContract({ address: this.address, abi: quantumAccountAbi, functionName: "hub" })
        .then((hub) => c.readContract({ address: hub as Address, abi: quantumHubAbi, functionName: "opFeeFor", args: [this.address] }) as Promise<bigint>),
    ]);
    // The EntryPoint takes the prefund from the deposit first and pulls any shortfall from the balance.
    const shortfall = dep >= prefund ? 0n : prefund - dep;
    const fromDeposit = dep - (prefund - shortfall);
    const fromBalance = bal - shortfall - fee;
    if (fromBalance < 0n) throw new Error("balance too low to pay for the sweep");
    const calls: Call[] = [];
    if (fromDeposit > 0n)
      calls.push({
        target: EXTERNAL.entryPoint,
        value: 0n,
        data: encodeFunctionData({ abi: entryPointAbi, functionName: "withdrawTo", args: [to, fromDeposit] }),
      });
    if (fromBalance > 0n) calls.push({ target: to, value: fromBalance, data: "0x" });
    if (calls.length === 0) throw new Error("nothing to sweep");
    return { ...draft, callData: encodeBatch(calls) };
  }

  /** Reads the account's balance and EntryPoint deposit and checks `op` against them (see fundsFor). */
  async funds(op: UserOp, fee: bigint): Promise<Funds> {
    const c = this.opts.client;
    const [bal, dep] = await Promise.all([
      c.getBalance({ address: this.address }),
      c.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "balanceOf", args: [this.address] }) as Promise<bigint>,
    ]);
    return fundsFor(op, bal, dep, fee);
  }

  /**
   * The hash a one-time key signs, computed locally from the operation and the client's configured chain (never the
   * RPC's word for it). The EntryPoint's own answer is checked against it, so a mismatch stops before a key is spent.
   */
  async userOpHash(op: UserOp): Promise<Hex> {
    const chainId = this.opts.client.chain?.id;
    if (!chainId) throw new Error("the client must be configured with its chain");
    const local = computeUserOpHash(op, chainId);
    const remote = (await this.opts.client.readContract({
      address: EXTERNAL.entryPoint,
      abi: entryPointAbi,
      functionName: "getUserOpHash",
      args: [op],
    })) as Hex;
    if (remote.toLowerCase() !== local.toLowerCase()) throw new Error("The network returned a different operation hash than this operation has: not signing");
    return local;
  }

  /** Signs with the master tree. Reserves (and burns locally) one leaf. */
  async sign(op: UserOp): Promise<UserOp> {
    const t = await this.currentTree();
    const hash = await this.userOpHash(op);
    const leaf = await this.reserveLeaf(t);
    return { ...op, signature: toHex(accountSignature(t, leaf, fromHex(hash))) };
  }

  /** callData that rotates the account to its next key tree (epoch + 1). */
  async rotationCallData(): Promise<Hex> {
    const next = await this.tree((await this.epoch()) + 1);
    return encodeExecute(
      this.address,
      0n,
      encodeFunctionData({
        abi: quantumAccountAbi,
        functionName: "rotateKey",
        args: [toHex(rootOf(next)), toHex(next.pubSeed)],
      }),
    );
  }

  /** Root and pubSeed of the next tree, for guardians to propose in a recovery. */
  async nextKeyFor(epoch: number) {
    const t = await this.tree(epoch);
    return { root: toHex(rootOf(t)), pubSeed: toHex(t.pubSeed) };
  }
}

/**
 * A session (agent) tree held by a bot. It signs with kind = 1 and its own leaf counter. Run ONE signer per session
 * tree, with a store that survives restarts: the counter is the only thing that stops a key being signed twice.
 * Concurrent sign() calls are serialized; pass `lock` when several processes share the store.
 */
export class SessionSigner {
  private readonly lock: <T>(fn: () => Promise<T>) => Promise<T>;
  constructor(
    readonly tree: TreeKeys,
    private readonly store: KeyStore = new MemoryStore(),
    lock?: <T>(fn: () => Promise<T>) => Promise<T>,
  ) {
    this.lock = lock ?? localLock();
  }
  get root(): Hex {
    return toHex(rootOf(this.tree));
  }
  get pubSeed(): Hex {
    return toHex(this.tree.pubSeed);
  }
  async sign(op: UserOp, hash: Hex): Promise<UserOp> {
    const k = `qwots:session:${this.root}`;
    const leaf = await this.lock(async () => {
      const next = Number((await this.store.get(k)) ?? -1) + 1;
      if (next >= 1 << this.tree.height) throw new Error("session tree exhausted");
      await this.store.set(k, String(next)); // spent from here on, whatever happens to the operation
      return next;
    });
    return { ...op, signature: toHex(sessionSignature(this.tree, leaf, fromHex(hash))) };
  }
}

async function loadTree(
  master: Uint8Array,
  epoch: number,
  height: number,
  store: KeyStore,
  onProgress?: (d: number, t: number) => void,
): Promise<TreeKeys> {
  // The cache key is the public seed, never anything secret. Leaves are public values too.
  const k = `qwots:tree:${toHex(deriveSeeds(master, epoch).pubSeed)}:${height}`;
  const cached = await store.get(k);
  const t = generateTree(master, epoch, height, { leaves: cached ? importLeaves(cached) : undefined, onProgress });
  if (!cached) await store.set(k, exportLeaves(t));
  return t;
}

// ───────────────────────────── submission ─────────────────────────────

export const serializeOp = (op: UserOp) =>
  Object.fromEntries(Object.entries(op).map(([k, v]) => [k, typeof v === "bigint" ? numberToHex(v) : v]));

export const deserializeOp = (o: Record<string, string>): UserOp => ({
  sender: getAddress(o.sender),
  nonce: BigInt(o.nonce),
  initCode: o.initCode as Hex,
  callData: o.callData as Hex,
  accountGasLimits: o.accountGasLimits as Hex,
  preVerificationGas: BigInt(o.preVerificationGas),
  gasFees: o.gasFees as Hex,
  paymasterAndData: o.paymasterAndData as Hex,
  signature: o.signature as Hex,
});

/** Sends a signed op to the project relayer, which only pays gas (its key controls nothing). */
export async function submitToRelayer(relayerUrl: string, op: UserOp): Promise<{ txHash: Hex }> {
  const r = await fetch(`${relayerUrl.replace(/\/$/, "")}/v1/userop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ op: serializeOp(op) }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? `relayer ${r.status}`);
  return j;
}

/** Self-bundling: any funded wallet can call handleOps and is repaid by the EntryPoint. */
export async function submitDirect(wallet: WalletClient, op: UserOp, beneficiary?: Address): Promise<Hex> {
  const account = wallet.account!;
  return wallet.writeContract({
    chain: wallet.chain,
    account,
    address: EXTERNAL.entryPoint,
    abi: entryPointAbi,
    functionName: "handleOps",
    args: [[op], beneficiary ?? account.address],
  });
}
