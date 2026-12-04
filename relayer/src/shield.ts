/**
 * Shielded pool relaying. Wallets prove on their own device (the relayer never sees a spend key) and hand the
 * finished transaction here, so the address that pays gas is the relayer's, not theirs.
 *
 * The relayer is paid only by the fee bound into the proof, out of the pool, so it sends a transaction only if:
 *   - it names this relayer and carries no deposit (the relayer never sends value);
 *   - it is built on the pool's current root (otherwise it would revert: answered "stale" so the wallet proves again);
 *   - it succeeds in simulation, and the fee covers the simulated gas at the current gas price.
 * The pool never reverts a verified transaction over a payout (undeliverable amounts are owed), so a transaction
 * that passes these checks cannot be made to fail on chain by its recipient.
 *
 * Cost control: the simulation (a full proof check on the node) runs before a job is queued, so junk never holds
 * the queue. Shield jobs are ordered in their own bounded queue (each is checked against the root the previous one
 * left); only the send itself goes through the nonce queue shared with UserOps. A transaction is never sent twice:
 * jobs are keyed by their nullifiers.
 */
import { parseAbi, type Address, type Hex, type PublicClient, type WalletClient, type Account, type Chain } from "viem";

export const shieldPoolAbi = parseAbi([
  "struct Transaction { bytes32 root; bytes32[2] nullifiers; bytes32[2] commitments; bytes32 newRoot; uint256 withdrawal; address recipient; address relayer; uint256 fee; bytes memo1; bytes memo2; }",
  "function transact(Transaction t, bytes proof) payable",
  "function root() view returns (bytes32)",
  "error BadProof()",
  "error StaleRoot()",
  "error DuplicateNullifier()",
  "error AlreadySpent(bytes32 nullifier)",
  "error TreeFull()",
  "error NotUnits()",
  "error TooLarge()",
  "error MemoTooLarge()",
  "error NoRecipient()",
  "error DepositCap()",
  "error TvlCap()",
  "error VerifyFailed(uint256 code)",
]);

const GWEI = 10n ** 9n;
/** Measured ≈ 9.6–9.7M gas per transaction including calldata; quoted with headroom. */
export const QUOTE_GAS = 10_500_000n;
const MARGIN_BPS = 2_000n; // +20% over the gas cost at the quoted price
export const MAX_SHIELD_BODY = 512 * 1024;
const MAX_PROOF = 120_000;
const MAX_MEMO = 2048;
const MAX_PENDING = 16;
const QUOTE_TTL_MS = 5_000;
const RECEIPT_TIMEOUT_MS = 120_000;
/** How long a sent transaction may hold the shield queue while it is not mined. */
const HOLD_MS = 10 * 60_000;
const REMEMBER_MS = 30 * 60_000;

export class StaleRootError extends Error {
  readonly status = 409;
  constructor() {
    super("stale root: the pool moved on, sync and prove again");
  }
}

export class BusyError extends Error {
  readonly status = 503;
  constructor() {
    super("the relayer is busy, try again shortly");
  }
}

// ───────────────────────────── input ─────────────────────────────

const b32 = (x: unknown): Hex => {
  if (typeof x !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(x)) throw new Error("expected a bytes32 hex string");
  return x.toLowerCase() as Hex;
};
const bytes = (x: unknown, max: number): Hex => {
  if (typeof x !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(x) || (x.length - 2) / 2 > max) throw new Error(`expected at most ${max} hex bytes`);
  return x as Hex;
};
const addr = (x: unknown): Address => {
  if (typeof x !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(x)) throw new Error("expected an address");
  return x as Address;
};
const uint = (x: unknown): bigint => {
  if (typeof x !== "string" || !/^[0-9]{1,30}$/.test(x)) throw new Error("expected a decimal amount in wei");
  return BigInt(x);
};
const pair = (x: unknown): [Hex, Hex] => {
  if (!Array.isArray(x) || x.length !== 2) throw new Error("expected a pair");
  return [b32(x[0]), b32(x[1])];
};

export function parseShieldTx(body: unknown) {
  if (!body || typeof body !== "object") throw new Error("malformed shielded transaction");
  const t = body as Record<string, unknown>;
  return {
    args: {
      root: b32(t.root),
      nullifiers: pair(t.nullifiers),
      commitments: pair(t.commitments),
      newRoot: b32(t.newRoot),
      withdrawal: uint(t.withdrawal),
      recipient: addr(t.recipient),
      relayer: addr(t.relayer),
      fee: uint(t.fee),
      memo1: bytes(t.memo1, MAX_MEMO),
      memo2: bytes(t.memo2, MAX_MEMO),
    },
    deposit: uint(t.deposit ?? "0"),
    proof: bytes(t.proof, MAX_PROOF),
  };
}

// ───────────────────────────── relay ─────────────────────────────

type Job = { txHash: Hex; gasUsed?: string; pending: boolean };

export function makeShieldRelay(opts: {
  pool: Address;
  client: PublicClient;
  wallet: WalletClient<any, Chain, Account>;
  /** The relayer's nonce queue, shared with UserOps: only the send goes through it. */
  sendQueue: <T>(job: () => Promise<T>) => Promise<T>;
}) {
  const { pool, client, wallet, sendQueue } = opts;
  const me = wallet.account.address;
  const readRoot = async () => ((await client.readContract({ address: pool, abi: shieldPoolAbi, functionName: "root" })) as Hex).toLowerCase();

  // Shield ordering queue, bounded. A sent transaction holds the queue until it is mined (or the wait gives up),
  // even after its caller got a "pending" answer: the next job would be proven on the root it is about to replace.
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let hold: Promise<unknown> = Promise.resolve();
  function inOrder<T>(job: () => Promise<T>): Promise<T> {
    if (pending >= MAX_PENDING) throw new BusyError();
    pending++;
    const run = tail.then(job, job).finally(() => pending--);
    tail = run.catch(() => undefined).then(() => hold);
    return run;
  }

  // transactions already handled, by nullifier pair: never send one twice
  const seen = new Map<string, { job: Promise<Job>; at: number }>();
  const forget = () => {
    const now = Date.now();
    for (const [k, v] of seen) if (now - v.at > REMEMBER_MS) seen.delete(k);
  };

  let cached: { at: number; value: Record<string, string> } | undefined;
  /** The fee a wallet should bind now: gas at today's price with a margin, rounded up to whole gwei. */
  async function quote() {
    if (cached && Date.now() - cached.at < QUOTE_TTL_MS) return cached.value;
    const gasPrice = await client.getGasPrice();
    const raw = (gasPrice * QUOTE_GAS * (10_000n + MARGIN_BPS)) / 10_000n;
    const fee = ((raw + GWEI - 1n) / GWEI) * GWEI;
    const value = { pool, relayer: me, fee: fee.toString(), gasPrice: gasPrice.toString(), gas: QUOTE_GAS.toString() };
    cached = { at: Date.now(), value };
    return value;
  }

  async function simulate(args: ReturnType<typeof parseShieldTx>["args"], proof: Hex): Promise<bigint> {
    try {
      return await client.estimateContractGas({ account: wallet.account, address: pool, abi: shieldPoolAbi, functionName: "transact", args: [args, proof] });
    } catch (e) {
      // a revert because the root moved meanwhile only means "prove again"
      if ((await readRoot()) !== args.root) throw new StaleRootError();
      throw e;
    }
  }

  async function relay(body: unknown): Promise<{ txHash: Hex; gasUsed?: string; pending?: boolean }> {
    const { args, deposit, proof } = parseShieldTx(body);
    if (deposit !== 0n) throw new Error("deposits are sent by the depositor, not through the relayer");
    if (args.relayer.toLowerCase() !== me.toLowerCase()) throw new Error(`the transaction must name this relayer (${me})`);
    forget();
    const key = `${args.nullifiers[0]}:${args.nullifiers[1]}`;
    const known = seen.get(key);
    if (known) {
      const j = await known.job;
      return { txHash: j.txHash, gasUsed: j.gasUsed, pending: j.pending };
    }
    // cheap and expensive checks before queueing: junk is refused without holding anyone up, and a fee that cannot
    // cover a transaction of this size is refused before the 8M-gas simulation
    const q = await quote();
    if (args.fee < BigInt(q.gasPrice) * QUOTE_GAS) throw new Error(`fee ${args.fee} is below the quote: ask for a new one`);
    if ((await readRoot()) !== args.root) throw new StaleRootError();
    await simulate(args, proof);

    const job = inOrder(async (): Promise<Job> => {
      // the previous shield job may have moved the root: check again, now in order
      if ((await readRoot()) !== args.root) throw new StaleRootError();
      const gas = await simulate(args, proof);
      const gasPrice = await client.getGasPrice();
      // the most this transaction can cost: its whole gas limit at the price it is sent with (pinned below)
      const limit = (gas * 12n) / 10n;
      if (args.fee < limit * gasPrice) throw new Error(`fee ${args.fee} does not cover the gas (up to ${limit} at ${gasPrice} wei): ask for a new quote`);
      const txHash = await sendQueue(() =>
        wallet.writeContract({
          address: pool,
          abi: shieldPoolAbi,
          functionName: "transact",
          args: [args, proof],
          gas: limit,
          maxFeePerGas: gasPrice,
          maxPriorityFeePerGas: 0n,
        }),
      );
      const mined = client.waitForTransactionReceipt({ hash: txHash, timeout: HOLD_MS, pollingInterval: 1_000 });
      hold = mined.catch(() => undefined);
      const answer = await Promise.race([mined, new Promise<undefined>((r) => setTimeout(() => r(undefined), RECEIPT_TIMEOUT_MS))]).catch(() => undefined);
      // not confirmed in time: report the hash, keep the job so the same transaction is never sent again
      if (!answer) return { txHash, pending: true };
      if (answer.status !== "success") throw new Error(`transaction ${txHash} reverted`);
      return { txHash, gasUsed: answer.gasUsed.toString(), pending: false };
    });
    seen.set(key, { job, at: Date.now() });
    try {
      return await job;
    } catch (e) {
      seen.delete(key); // nothing was sent (or it reverted): the wallet may try again
      throw e;
    }
  }

  return { quote, relay };
}
