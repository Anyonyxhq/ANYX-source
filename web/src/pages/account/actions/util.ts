import { parseUnits, type Address, type Hex } from "viem";
import { encodeExecute } from "@sdk/account.js";

/** Parses a decimal amount; undefined for empty, invalid or non-positive input. */
export function parseAmount(s: string, decimals = 18): bigint | undefined {
  const t = s.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") return undefined;
  try {
    const v = parseUnits(t, decimals);
    return v > 0n ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Account-administration calls (rotateKey, setGuardians, addSession…) are onlySelf: route them through execute. */
export const selfCall = (account: Address, data: Hex) => encodeExecute(account, 0n, data);

export const MAX_U128 = (1n << 128n) - 1n;
