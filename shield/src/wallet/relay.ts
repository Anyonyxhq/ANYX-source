import type { PoolTransaction } from "../spend/pool.js";
import type { Relay } from "./send.js";
import type { ShieldScanner } from "./scanner.js";

/**
 * Talking to a relayer (relayer/src/shield.ts). The wallet proves on its own device and only hands over the
 * finished transaction; the relayer pays gas and is repaid by the fee bound into the proof.
 *
 * A relayer is not trusted with anything but liveness:
 *   - its quote is checked against the wallet's own fee limit before anything is proven;
 *   - its answers are parsed defensively (addresses, amounts, hashes);
 *   - a "stale" answer is believed only if the pool's root really moved, and before proving again the wallet checks
 *     that the previous attempt did not land after all, so a lying relayer cannot make it pay twice.
 */

export interface RelayerQuote extends Relay {
  pool: string;
}

export class StaleRootError extends Error {
  constructor() {
    super("the pool moved on before this transaction landed");
  }
}

const isAddress = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-fA-F]{40}$/.test(x);
const isTxHash = (x: unknown): x is string => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
const isAmount = (x: unknown): x is string => typeof x === "string" && /^[0-9]{1,30}$/.test(x);

const json = (t: PoolTransaction) =>
  JSON.stringify({ ...t, deposit: t.deposit.toString(), withdrawal: t.withdrawal.toString(), fee: t.fee.toString() });

export async function relayerQuote(url: string): Promise<RelayerQuote> {
  const r = await fetch(`${url}/v1/shield/quote`);
  if (!r.ok) throw new Error(`relayer quote failed: ${r.status}`);
  const q = (await r.json()) as Record<string, unknown>;
  if (!isAddress(q.pool) || !isAddress(q.relayer) || !isAmount(q.fee)) throw new Error("the relayer sent a malformed quote");
  return { pool: q.pool, relayer: q.relayer, fee: BigInt(q.fee) };
}

export async function submitToRelayer(url: string, tx: PoolTransaction): Promise<{ txHash: string }> {
  if (tx.deposit !== 0n) throw new Error("deposits are sent by the depositor, not through a relayer");
  const r = await fetch(`${url}/v1/shield/tx`, { method: "POST", headers: { "content-type": "application/json" }, body: json(tx) });
  const body = (await r.json().catch(() => ({}))) as { txHash?: unknown; error?: unknown; stale?: unknown };
  if (r.status === 409) throw new StaleRootError();
  if (!r.ok || !isTxHash(body.txHash)) throw new Error(`relayer refused the transaction: ${typeof body.error === "string" ? body.error.slice(0, 200) : r.status}`);
  return { txHash: body.txHash };
}

export interface RelayedResult {
  /** The landed transaction, or null when an earlier attempt landed although the relayer reported it stale. */
  txHash: string | null;
  attempts: number;
  /** The fee bound into the transaction that landed, in wei. */
  fee: bigint;
}

/**
 * Quote, sync, prove and submit; on a stale root, sync and prove again (up to `tries` attempts).
 * `sync` must bring `scanner` to the pool's current state; `build` proves with the given relay terms.
 * `maxFee` (wei) is the most the user agreed to pay the relayer.
 */
export async function sendViaRelayer(opts: {
  url: string;
  pool: string;
  scanner: ShieldScanner;
  sync: () => Promise<void>;
  build: (relay: Relay) => Promise<PoolTransaction>;
  maxFee: bigint;
  tries?: number;
  onAttempt?: (attempt: number) => void;
}): Promise<RelayedResult> {
  const tries = opts.tries ?? 4;
  let previous: PoolTransaction | undefined;
  for (let attempt = 1; ; attempt++) {
    opts.onAttempt?.(attempt);
    const q = await relayerQuote(opts.url);
    if (q.pool.toLowerCase() !== opts.pool.toLowerCase()) throw new Error(`this relayer serves pool ${q.pool}, not ${opts.pool}`);
    if (q.fee > opts.maxFee) throw new Error(`the relayer asks ${q.fee} wei, above your limit of ${opts.maxFee} wei`);
    await opts.sync();
    if (previous) {
      // The previous attempt may have landed although the relayer said "stale": then stop, never pay twice.
      if (previous.nullifiers.some((nf) => opts.scanner.isSpent(nf))) return { txHash: null, attempts: attempt - 1, fee: previous.fee };
      // "Stale" while the root has not moved is a false answer: do not keep proving for this relayer.
      if (opts.scanner.rootHex() === previous.root.toLowerCase()) throw new Error("the relayer reported a stale root but the pool has not moved: try another relayer");
    }
    const tx = await opts.build({ relayer: q.relayer, fee: q.fee });
    try {
      return { ...(await submitToRelayer(opts.url, tx)), attempts: attempt, fee: q.fee };
    } catch (e) {
      if (!(e instanceof StaleRootError) || attempt >= tries) throw e;
      previous = tx;
    }
  }
}
