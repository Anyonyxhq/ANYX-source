/**
 * Helpers for the two standalone extras: QuantumInheritance (dead-man switch) and SealedOTC (sealed-terms escrow).
 * Mirrors contracts/src/inheritance/QuantumInheritance.sol and contracts/src/otc/SealedOTC.sol.
 *
 * Everything here only builds call data / Call[] for a Quantum Account to send through `execute`/`executeBatch`
 * (see QuantumWallet), or for an ordinary wallet to send directly.
 */
import {
  type Address,
  type Hex,
  bytesToHex,
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  hexToBytes,
  keccak256,
  stringToHex,
  zeroAddress,
} from "viem";
import { quantumAccountAbi, quantumInheritanceAbi, quantumMailboxAbi, sealedOTCAbi } from "./abi.js";
import type { Call } from "./account.js";
import { generateTree, rootOf, toHex, type TreeKeys, DEFAULT_HEIGHT } from "./qwots.js";
import { open, seal } from "./mlkem.js";

// ───────────────────────────── QuantumInheritance ─────────────────────────────

export const INHERITANCE_MIN_PERIOD = 30n * 86_400n;
export const INHERITANCE_MAX_PERIOD = 3650n * 86_400n;

/**
 * Epochs reserved for inheritance trees. The heir's key tree must be FRESH and used for nothing else: accounts
 * track burned one-time leaves per root, so a tree that also signs for another account could sign the same leaf
 * twice and leak its key. Index n uses epoch HEIR_EPOCH_BASE + n of the heir's own master secret, far away from
 * the epochs a wallet reaches through normal key rotation.
 */
export const HEIR_EPOCH_BASE = 1_000_000;

/** The heir's reserved tree (and the `heirRoot`/`heirPubSeed` to give the owner). Height 10 takes a few seconds. */
export function heirTree(heirMaster: Uint8Array, index = 0, height = DEFAULT_HEIGHT): TreeKeys & { heirRoot: Hex; heirPubSeed: Hex } {
  const t = generateTree(heirMaster, HEIR_EPOCH_BASE + index, height);
  return { ...t, heirRoot: toHex(rootOf(t)), heirPubSeed: toHex(t.pubSeed) };
}

function checkPeriod(p: bigint) {
  if (p < INHERITANCE_MIN_PERIOD || p > INHERITANCE_MAX_PERIOD) {
    throw new Error(`inactivityPeriod must be between 30 and 3650 days (got ${p} s)`);
  }
}

export const encodeInheritanceConfigure = (heirRoot: Hex, heirPubSeed: Hex, inactivityPeriod: bigint): Hex => {
  checkPeriod(inactivityPeriod);
  return encodeFunctionData({
    abi: quantumInheritanceAbi,
    functionName: "configure",
    args: [heirRoot, heirPubSeed, inactivityPeriod],
  });
};

export const encodeInheritanceCancel = (): Hex =>
  encodeFunctionData({ abi: quantumInheritanceAbi, functionName: "cancel", args: [] });

export const encodeInheritancePoke = (account: Address): Hex =>
  encodeFunctionData({ abi: quantumInheritanceAbi, functionName: "poke", args: [account] });

export const encodeInheritanceTrigger = (account: Address): Hex =>
  encodeFunctionData({ abi: quantumInheritanceAbi, functionName: "trigger", args: [account] });

const encodeSetGuardians = (guardians: Address[], threshold: number): Hex =>
  encodeFunctionData({ abi: quantumAccountAbi, functionName: "setGuardians", args: [guardians, threshold] });

/**
 * The install batch for `executeBatch`: keeps the existing guardians, adds the module, sets the threshold, then
 * configures the plan. Note that `setGuardians` cancels any pending recovery. Threshold 1 lets the module act
 * alone; threshold k > 1 needs k - 1 other guardians to approve the heir's recovery as witnesses.
 */
export function inheritanceInstallCalls(p: {
  inheritance: Address;
  account: Address;
  existingGuardians: readonly Address[];
  threshold: number;
  heirRoot: Hex;
  heirPubSeed: Hex;
  inactivityPeriod: bigint;
}): Call[] {
  const module = getAddress(p.inheritance);
  const guardians = p.existingGuardians.map((g) => getAddress(g)).filter((g) => g !== module);
  guardians.push(module);
  if (guardians.length > 7) throw new Error("QuantumAccount allows at most 7 guardians");
  if (p.threshold < 1 || p.threshold > guardians.length) throw new Error("bad threshold");
  return [
    { target: p.account, value: 0n, data: encodeSetGuardians(guardians, p.threshold) },
    { target: module, value: 0n, data: encodeInheritanceConfigure(p.heirRoot, p.heirPubSeed, p.inactivityPeriod) },
  ];
}

/** The removal batch: delete the plan, drop the module from the guardians (also cancels a pending recovery). */
export function inheritanceRemoveCalls(p: {
  inheritance: Address;
  account: Address;
  existingGuardians: readonly Address[];
  threshold: number;
}): Call[] {
  const module = getAddress(p.inheritance);
  const guardians = p.existingGuardians.map((g) => getAddress(g)).filter((g) => g !== module);
  const threshold = guardians.length === 0 ? 0 : Math.min(Math.max(p.threshold, 1), guardians.length);
  return [
    { target: module, value: 0n, data: encodeInheritanceCancel() },
    { target: p.account, value: 0n, data: encodeSetGuardians(guardians, threshold) },
  ];
}

// ───────────────────────────── SealedOTC ─────────────────────────────

/** Native HYPE in OTC terms. */
export const OTC_NATIVE: Address = zeroAddress;

export interface OtcTerms {
  maker: Address;
  sellToken: Address; // escrowed by the maker; OTC_NATIVE = HYPE
  sellAmount: bigint;
  buyToken: Address; // paid by the taker; OTC_NATIVE = HYPE
  buyAmount: bigint;
  taker: Address; // zeroAddress = anyone who knows the terms (front-runnable once revealed)
  expiry: bigint; // unix seconds; fills allowed while block.timestamp < expiry
}

const TERMS_TUPLE = {
  type: "tuple",
  components: [
    { name: "maker", type: "address" },
    { name: "sellToken", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "buyToken", type: "address" },
    { name: "buyAmount", type: "uint256" },
    { name: "taker", type: "address" },
    { name: "expiry", type: "uint64" },
  ],
} as const;

/** 32 random bytes. Never use a guessable salt: the commitment would leak the price to a brute-force search. */
export const newOtcSalt = (): Hex => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

/** keccak256(abi.encode(terms, salt)), identical to SealedOTC.commitmentOf. */
export const otcCommitment = (t: OtcTerms, salt: Hex): Hex =>
  keccak256(encodeAbiParameters([TERMS_TUPLE, { type: "bytes32" }], [t, salt]));

export const encodeOtcCreate = (sellToken: Address, sellAmount: bigint, expiry: bigint, commitment: Hex): Hex =>
  encodeFunctionData({ abi: sealedOTCAbi, functionName: "create", args: [sellToken, sellAmount, expiry, commitment] });

export const encodeOtcFill = (orderId: bigint, t: OtcTerms, salt: Hex): Hex =>
  encodeFunctionData({ abi: sealedOTCAbi, functionName: "fill", args: [orderId, t, salt] });

export const encodeOtcCancel = (orderId: bigint): Hex =>
  encodeFunctionData({ abi: sealedOTCAbi, functionName: "cancel", args: [orderId] });

export const encodeOtcRefund = (orderId: bigint): Hex =>
  encodeFunctionData({ abi: sealedOTCAbi, functionName: "refund", args: [orderId] });

const approveCall = (token: Address, spender: Address, amount: bigint): Call => ({
  target: token,
  value: 0n,
  data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }),
});

/** Maker side as Calls (approve + create for an ERC-20, create with value for HYPE). */
export function otcMakerCalls(otc: Address, t: OtcTerms, salt: Hex): Call[] {
  const create: Call = {
    target: otc,
    value: t.sellToken === OTC_NATIVE ? t.sellAmount : 0n,
    data: encodeOtcCreate(t.sellToken, t.sellAmount, t.expiry, otcCommitment(t, salt)),
  };
  return t.sellToken === OTC_NATIVE ? [create] : [approveCall(t.sellToken, otc, t.sellAmount), create];
}

/** Taker side as Calls (approve + fill for an ERC-20 ask, fill with value for HYPE). */
export function otcTakerCalls(otc: Address, orderId: bigint, t: OtcTerms, salt: Hex): Call[] {
  const fill: Call = {
    target: otc,
    value: t.buyToken === OTC_NATIVE ? t.buyAmount : 0n,
    data: encodeOtcFill(orderId, t, salt),
  };
  return t.buyToken === OTC_NATIVE ? [fill] : [approveCall(t.buyToken, otc, t.buyAmount), fill];
}

// ───────────────────────────── sealing OTC terms (ML-KEM-768 + AES-256-GCM) ─────────────────────────────

/** What the maker sends to the taker: everything needed to verify the order on-chain and fill it. */
export interface OtcEnvelope {
  chainId: bigint;
  otc: Address;
  orderId: bigint;
  terms: OtcTerms;
  salt: Hex;
}

const ENVELOPE_TAG = keccak256(stringToHex("SealedOTC/terms/v1"));
const ENVELOPE_PARAMS = [
  { type: "bytes32" },
  { type: "uint256" },
  { type: "address" },
  { type: "uint256" },
  TERMS_TUPLE,
  { type: "bytes32" },
] as const;

export const encodeOtcEnvelope = (e: OtcEnvelope): Hex =>
  encodeAbiParameters(ENVELOPE_PARAMS, [ENVELOPE_TAG, e.chainId, e.otc, e.orderId, e.terms, e.salt]);

export function decodeOtcEnvelope(data: Hex): OtcEnvelope {
  const [tag, chainId, otc, orderId, terms, salt] = decodeAbiParameters(ENVELOPE_PARAMS, data);
  if (tag !== ENVELOPE_TAG) throw new Error("not a SealedOTC envelope");
  return { chainId, otc, orderId, terms: { ...terms }, salt };
}

/** AES-GCM associated data: binds the sealed message to its sender and recipient (as the mailbox shows them). */
export const otcAad = (from: Address, to: Address): Uint8Array =>
  hexToBytes(concatHex([stringToHex("SealedOTC/v1"), getAddress(from), getAddress(to)]));

/**
 * Seals the terms for the taker's published ML-KEM-768 key (QuantumMailbox.encapsulationKey(taker)).
 * Send the result with `encodeMailboxSend(taker, kemCiphertext, payload)` from the maker's account.
 */
export async function sealOtcTerms(recipientKey: Uint8Array, e: OtcEnvelope, from: Address, to: Address) {
  const { kemCiphertext, payload } = await seal(recipientKey, hexToBytes(encodeOtcEnvelope(e)), otcAad(from, to));
  return { kemCiphertext: toHex(kemCiphertext), payload: toHex(payload) };
}

/**
 * Opens sealed terms and checks them. Pass the on-chain order (`SealedOTC.orders(id)`) as `order` to verify that
 * the commitment and the public half (maker, sold asset and amount, expiry) match what is really escrowed.
 * Without it, only the envelope's integrity is checked.
 */
export async function openOtcTerms(
  secretKey: Uint8Array,
  kemCiphertext: Hex,
  payload: Hex,
  from: Address,
  to: Address,
  order?: { maker: Address; expiry: bigint; sellToken: Address; sellAmount: bigint; commitment: Hex },
): Promise<OtcEnvelope> {
  const pt = await open(secretKey, hexToBytes(kemCiphertext), hexToBytes(payload), otcAad(from, to));
  const e = decodeOtcEnvelope(bytesToHex(pt));
  if (order) {
    const t = e.terms;
    if (otcCommitment(t, e.salt) !== order.commitment.toLowerCase()) throw new Error("commitment mismatch");
    if (
      getAddress(t.maker) !== getAddress(order.maker) ||
      getAddress(t.sellToken) !== getAddress(order.sellToken) ||
      t.sellAmount !== order.sellAmount ||
      t.expiry !== order.expiry
    ) {
      throw new Error("terms do not match the escrowed order");
    }
  }
  return e;
}

/** QuantumMailbox.send call data (send it with the mailbox fee as value unless the sender is tier 1+). */
export const encodeMailboxSend = (to: Address, kemCiphertext: Hex, payload: Hex): Hex =>
  encodeFunctionData({ abi: quantumMailboxAbi, functionName: "send", args: [to, kemCiphertext, payload] });
