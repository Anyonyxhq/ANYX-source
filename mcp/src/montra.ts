/** Montra: public API reads, HYPE-pair pool keys, exact on-chain quotes and swap calldata. */
import {
  encodeAbiParameters,
  encodeFunctionData,
  decodeFunctionResult,
  keccak256,
  erc20Abi,
  getAddress,
  maxUint256,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { EXTERNAL, poolKeyFor } from "../../sdk/src/addresses.js";
import { montraRouterAbi } from "../../sdk/src/abi.js";
import { QUOTE_HELPER_RUNTIME, quoteHelperAbi } from "./quoteHelper.js";

export const ROUTER = EXTERNAL.montra.router as Address;
export const HOOK = EXTERNAL.montra.hook as Address;
const API = EXTERNAL.montra.api;

export function poolIdOf(token: Address): Hex {
  const k = poolKeyFor(token);
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  );
}

/**
 * Text that anyone can choose (token names and symbols, API fields) reaches the model through tool results. Control
 * and bidirectional-override characters are removed and the length is capped, so it cannot hide or reorder what the
 * model reads. It is still attacker-chosen text: the tools label it as data.
 */
export function untrusted(s: string, max = 64): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").slice(0, max);
}

/** `untrusted` on every string inside an API answer. */
function scrub(v: unknown): unknown {
  if (typeof v === "string") return untrusted(v, 256);
  if (Array.isArray(v)) return v.slice(0, 500).map(scrub);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).slice(0, 100).map(([k, x]) => [untrusted(k), scrub(x)]));
  return v;
}

async function api(path: string): Promise<any | null> {
  const r = await fetch(`${API}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Montra API ${r.status} for ${path}`);
  return scrub(await r.json());
}

export async function apiToken(token: Address): Promise<any | null> {
  try {
    const j = await api(`/api/tokens/${token.toLowerCase()}`);
    return j?.token ?? j ?? null;
  } catch (e) {
    return { apiError: (e as Error).message };
  }
}

export async function apiHolders(token: Address, limit: number) {
  return api(`/api/tokens/${token.toLowerCase()}/holders?limit=${limit}`);
}

export async function apiTokens(limit: number) {
  return api(`/api/tokens?limit=${limit}`);
}

export async function erc20Meta(client: PublicClient, token: Address) {
  const [name, symbol, decimals, totalSupply] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "name" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    client.readContract({ address: token, abi: erc20Abi, functionName: "totalSupply" }),
  ]);
  return { name: untrusted(name), symbol: untrusted(symbol, 32), decimals, totalSupply };
}

/**
 * Exact quote: runs the real LaunchRouter swap in an eth_call, with QuoteHelper's code placed at `holder` through a
 * state override. Buy: `holder` gets `amountIn` HYPE in the override. Sell: `holder` must really hold the tokens
 * (its token balance is real chain state); the helper approves the router itself.
 */
export async function quoteSwap(
  client: PublicClient,
  token: Address,
  side: "buy" | "sell",
  amountIn: bigint,
  holder?: Address,
): Promise<bigint> {
  const at = holder ?? ("0x0000000000000000000000000000000000c0de01" as Address);
  const data = encodeFunctionData({
    abi: quoteHelperAbi,
    functionName: "quote",
    args: [ROUTER, poolKeyFor(token), side === "buy", amountIn],
  });
  const { data: ret } = await client.call({
    to: getAddress(at),
    data,
    stateOverride: [
      { address: getAddress(at), code: QUOTE_HELPER_RUNTIME, balance: side === "buy" ? amountIn * 2n + 10n ** 18n : undefined },
    ],
  });
  if (!ret) throw new Error("quote returned no data");
  return decodeFunctionResult({ abi: quoteHelperAbi, functionName: "quote", data: ret }) as bigint;
}

export function swapCalldata(token: Address, side: "buy" | "sell", amountIn: bigint, minOut: bigint, recipient: Address, deadline: bigint) {
  return encodeFunctionData({
    abi: montraRouterAbi,
    functionName: "swapExactIn",
    args: [{ key: poolKeyFor(token), zeroForOne: side === "buy", amountIn, minAmountOut: minOut, recipient, deadline }],
  });
}

export function approveCalldata(spender: Address, amount: bigint) {
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] });
}

export { maxUint256 };

/**
 * Checks that `token` trades against native HYPE in the standard Montra pool. If the Montra API lists the token,
 * its quote currency must be native HYPE and its poolId must match the standard key; tokens the API does not know
 * (for example on a fork) are accepted when the on-chain quote succeeds.
 */
export async function assertHypePair(client: PublicClient, token: Address) {
  const info = await apiToken(token);
  if (info && !info.apiError) {
    if (info.quote && info.quote.native !== true) throw new Error(`token is quoted in ${info.quote.symbol}, only HYPE pairs are supported`);
    if (info.poolId && info.poolId.toLowerCase() !== poolIdOf(token).toLowerCase()) {
      throw new Error(`Montra poolId ${info.poolId} does not match the standard HYPE pool key`);
    }
  }
  return info;
}
