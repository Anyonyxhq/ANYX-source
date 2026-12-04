import { erc20Abi, getAddress, hexToBytes, zeroAddress, type Address, type Hex } from "viem";
import { sealedOTCAbi, quantumMailboxAbi } from "@sdk/abi.js";
import { openOtcTerms, type OtcEnvelope, type OtcTerms } from "@sdk/extras.js";
import { chain } from "../config";
import { publicClient } from "./clients";
import { fetchLogs } from "./logs";

export const ORDER_STATUS = ["None", "Open", "Filled", "Cancelled", "Refunded"] as const;
export type OrderStatus = (typeof ORDER_STATUS)[number];

export interface OnchainOrder {
  id: bigint;
  maker: Address;
  expiry: bigint;
  status: OrderStatus;
  sellToken: Address;
  sellAmount: bigint;
  commitment: Hex;
}

export async function readOrder(otc: Address, id: bigint): Promise<OnchainOrder> {
  const r = (await publicClient.readContract({ address: otc, abi: sealedOTCAbi, functionName: "orders", args: [id] })) as readonly [Address, bigint, number, Address, bigint, Hex];
  return { id, maker: r[0], expiry: BigInt(r[1]), status: ORDER_STATUS[Number(r[2])] ?? "None", sellToken: r[3], sellAmount: r[4], commitment: r[5] };
}

// ───────────────────────────── token metadata ─────────────────────────────

export interface TokenMeta {
  symbol: string;
  decimals: number;
}
const metaCache = new Map<string, Promise<TokenMeta>>();

export function tokenMeta(token: Address): Promise<TokenMeta> {
  if (token === zeroAddress) return Promise.resolve({ symbol: "HYPE", decimals: 18 });
  const k = token.toLowerCase();
  let p = metaCache.get(k);
  if (!p) {
    p = Promise.all([
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => "token"),
      publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    ]).then(([symbol, decimals]) => ({ symbol: String(symbol), decimals: Number(decimals) }));
    p.catch(() => metaCache.delete(k));
    metaCache.set(k, p);
  }
  return p;
}

// ───────────────────────────── the maker's own records (this browser) ─────────────────────────────

/**
 * The maker keeps the terms and salt locally: they are needed to send the sealed terms, and the salt must never be
 * guessable. They only reveal the price, never a key.
 */
export interface MakerRecord {
  commitment: Hex;
  terms: Record<keyof OtcTerms, string>;
  salt: Hex;
  deliverTo: Address;
  createdAt: number;
  orderId?: string;
  sentAt?: number;
}

const recKey = (otc: Address, maker: Address) => `qe/otc/${chain.id}/${otc.toLowerCase()}/${maker.toLowerCase()}`;

export const termsToJson = (t: OtcTerms): MakerRecord["terms"] => ({
  maker: t.maker,
  sellToken: t.sellToken,
  sellAmount: t.sellAmount.toString(),
  buyToken: t.buyToken,
  buyAmount: t.buyAmount.toString(),
  taker: t.taker,
  expiry: t.expiry.toString(),
});

export const termsFromJson = (t: MakerRecord["terms"]): OtcTerms => ({
  maker: getAddress(t.maker),
  sellToken: getAddress(t.sellToken),
  sellAmount: BigInt(t.sellAmount),
  buyToken: getAddress(t.buyToken),
  buyAmount: BigInt(t.buyAmount),
  taker: getAddress(t.taker),
  expiry: BigInt(t.expiry),
});

export function loadRecords(otc: Address, maker: Address): MakerRecord[] {
  try {
    return JSON.parse(localStorage.getItem(recKey(otc, maker)) ?? "[]") as MakerRecord[];
  } catch {
    return [];
  }
}

export function saveRecord(otc: Address, maker: Address, r: MakerRecord) {
  const all = loadRecords(otc, maker).filter((x) => x.commitment !== r.commitment);
  all.push(r);
  localStorage.setItem(recKey(otc, maker), JSON.stringify(all));
}

// ───────────────────────────── chain reads ─────────────────────────────

export interface MyOrder extends OnchainOrder {
  role: "maker" | "taker";
  record?: MakerRecord;
  /** Filled orders: what the taker paid (from the OrderFilled event). */
  paid?: { token: Address; amount: bigint };
}

/** Orders this account made (OrderCreated) or filled (OrderFilled), newest first, merged with local maker records. */
export async function readMyOrders(otc: Address, me: Address): Promise<MyOrder[]> {
  const [created, filled] = await Promise.all([
    fetchLogs((fromBlock, toBlock) => publicClient.getContractEvents({ address: otc, abi: sealedOTCAbi, eventName: "OrderCreated", args: { maker: me }, fromBlock, toBlock })),
    fetchLogs((fromBlock, toBlock) => publicClient.getContractEvents({ address: otc, abi: sealedOTCAbi, eventName: "OrderFilled", args: { taker: me }, fromBlock, toBlock })),
  ]);
  const records = loadRecords(otc, me);
  const ids = new Map<string, "maker" | "taker">();
  for (const l of created) ids.set(String(l.args.id), "maker");
  for (const l of filled) if (!ids.has(String(l.args.id))) ids.set(String(l.args.id), "taker");
  const paidBy = new Map(filled.map((l) => [String(l.args.id), { token: l.args.buyToken as Address, amount: l.args.buyAmount as bigint }]));
  const out = await Promise.all(
    [...ids.entries()].map(async ([id, role]) => {
      const o = await readOrder(otc, BigInt(id));
      const record = records.find((r) => r.commitment.toLowerCase() === o.commitment.toLowerCase());
      // Remember the id of a record created before its order id was known.
      if (record && record.orderId !== id) saveRecord(otc, me, { ...record, orderId: id });
      return { ...o, role, record: record ? { ...record, orderId: id } : undefined, paid: paidBy.get(id) };
    }),
  );
  return out.sort((a, b) => (b.id > a.id ? 1 : -1));
}

export interface SealedOffer {
  messageId: bigint;
  from: Address;
  envelope?: OtcEnvelope;
  order?: OnchainOrder;
  /** Why the offer cannot be used: undecryptable, wrong chain/contract, or it does not match the escrow. */
  problem?: string;
}

/**
 * Sealed messages to `me` that are SealedOTC terms. Each is opened, then checked with the SDK's openOtcTerms against
 * the escrowed order on-chain (commitment, maker, sold asset and amount, expiry), before anything can be filled.
 * Plain sealed text messages fail to open with the OTC associated data and are skipped.
 */
export async function readSealedOffers(mailbox: Address, otc: Address, me: Address, sk: Uint8Array): Promise<SealedOffer[]> {
  const logs = await fetchLogs((fromBlock, toBlock) =>
    publicClient.getContractEvents({ address: mailbox, abi: quantumMailboxAbi, eventName: "Sealed", args: { to: me }, fromBlock, toBlock }),
  );
  const out: SealedOffer[] = [];
  for (const l of logs) {
    const from = l.args.from as Address;
    const kem = l.args.kemCiphertext as Hex;
    const payload = l.args.payload as Hex;
    let env: OtcEnvelope;
    try {
      env = await openOtcTerms(sk, kem, payload, from, me);
    } catch {
      continue; // not OTC terms (or not for this key)
    }
    const base = { messageId: l.args.id as bigint, from, envelope: env };
    if (env.chainId !== BigInt(chain.id) || getAddress(env.otc) !== getAddress(otc)) {
      out.push({ ...base, problem: "These terms are for a different chain or OTC contract." });
      continue;
    }
    if (getAddress(env.terms.maker) !== getAddress(from)) {
      out.push({ ...base, problem: "The sender is not the maker named in the terms." });
      continue;
    }
    try {
      const order = await readOrder(otc, env.orderId);
      try {
        await openOtcTerms(sk, kem, payload, from, me, order);
        out.push({ ...base, order });
      } catch (e) {
        out.push({ ...base, order, problem: `Does not match the escrow on-chain: ${(e as Error).message}.` });
      }
    } catch (e) {
      out.push({ ...base, problem: `Could not read order #${env.orderId}: ${(e as Error).message}` });
    }
  }
  return out.reverse();
}

export const encapsulationKey = async (mailbox: Address, who: Address): Promise<Uint8Array | undefined> => {
  const ek = (await publicClient.readContract({ address: mailbox, abi: quantumMailboxAbi, functionName: "encapsulationKey", args: [who] })) as Hex;
  return ek && ek !== "0x" ? hexToBytes(ek) : undefined;
};
