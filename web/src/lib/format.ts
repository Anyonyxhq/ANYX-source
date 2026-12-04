import { BaseError, ContractFunctionRevertedError, formatUnits, UserRejectedRequestError } from "viem";

const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Formats base units with thousands separators and at most `maxFrac` fraction digits (trailing zeros trimmed). */
export function fmtUnits(v: bigint | undefined | null, decimals = 18, maxFrac = 4): string {
  if (v === undefined || v === null) return "–";
  const neg = v < 0n;
  const s = formatUnits(neg ? -v : v, decimals);
  const [i, f = ""] = s.split(".");
  let frac = f.slice(0, maxFrac).replace(/0+$/, "");
  if (!frac && f && /[1-9]/.test(f) && i === "0") {
    // Tiny non-zero value: show it rather than a misleading 0.
    return (neg ? "-" : "") + "<0." + "0".repeat(Math.max(0, maxFrac - 1)) + "1";
  }
  return (neg ? "-" : "") + group(i) + (frac ? "." + frac : "");
}

export const fmtHype = (v: bigint | undefined | null, maxFrac = 4) => (v === undefined || v === null ? "–" : `${fmtUnits(v, 18, maxFrac)} HYPE`);

export const fmtPct = (n: number | undefined, digits = 1) => (n === undefined || Number.isNaN(n) ? "–" : `${n.toFixed(digits)}%`);
export const fmtBps = (bps: number | bigint) => `${(Number(bps) / 100).toFixed(Number(bps) % 100 ? 1 : 0)}%`;

export const short = (a: string, n = 4) => (a.length > 2 * n + 4 ? `${a.slice(0, n + 2)}…${a.slice(-n)}` : a);

export function fmtUsd(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return "–";
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

export function fmtDuration(seconds: number): string {
  if (seconds <= 0) return "now";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${Math.ceil(seconds)}s`;
}

export const fmtDate = (unix: number | bigint) =>
  new Date(Number(unix) * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Plain-language explanations of the custom errors the contracts can revert with. */
const EXPLAIN: Record<string, string> = {
  TierTooLow: "This needs a higher staking tier.",
  BuybackNotReady: "Not ready yet: the minimum interval has not passed, or there is nothing to spend.",
  ImpactTooHigh: "That amount would move the price more than the allowed bound. Try a smaller amount.",
  AboveCap: "Amount is above the allowed cap.",
  NotBroken: "The canary balance has not dropped, so there is nothing to trigger.",
  FeeTooLow: "The message fee was not attached.",
  NoRecipientKey: "The recipient has not published a sealed-message key yet.",
  SessionExists: "That session key was added before (revoked sessions can never be re-added). Use a new label.",
  BadGuardians: "Guardian list rejected: at most 7 unique addresses, not this account, and a threshold between 1 and the count.",
  NotGuardian: "Only a guardian of that account can do this.",
  NoRecovery: "There is no matching recovery in progress.",
  RecoveryNotReady: "The recovery delay has not passed or approvals are missing.",
  AlreadyApproved: "This guardian already approved.",
  Insufficient: "Not enough staked for that.",
  Locked: "Still in the 7-day unstake cooldown.",
  ZeroAmount: "Enter an amount above zero.",
  FeeUnpaid: "The account could not pay the operation fee. Add HYPE.",
  NotEligible: "This account is not eligible for sponsored gas (needs tier 3).",
  OverBudget: "Today's sponsored gas budget is used up. Pay gas from the account instead.",
};

export function errMsg(e: unknown): string {
  if (e instanceof BaseError) {
    if (e.walk((x) => x instanceof UserRejectedRequestError)) return "You rejected the request in your wallet.";
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    const name = rev?.data?.errorName;
    if (name) {
      const args = rev?.data?.args?.length ? `(${rev.data.args.map(String).join(", ")})` : "";
      if (name === "FailedOp" || name === "FailedOpWithRevert") {
        return explainAA(String(rev?.data?.args?.[1] ?? ""));
      }
      return `${name}${args}${EXPLAIN[name] ? `: ${EXPLAIN[name]}` : ""}`;
    }
    const aa = /AA\d\d [^"\n]*/.exec(e.message);
    if (aa) return explainAA(aa[0].trim());
    return e.shortMessage || e.message;
  }
  if (e instanceof Error) {
    const aa = /AA\d\d [^"\n]*/.exec(e.message);
    if (aa) return explainAA(aa[0].trim());
    return e.message;
  }
  return String(e);
}

/** ERC-4337 EntryPoint reason codes, in plain words. */
const AA: Record<string, string> = {
  AA10: "The account is already deployed but the operation still carried deploy code. Try again.",
  AA13: "Deploying the account failed. Check that the factory address is right.",
  AA21: "The account does not hold enough HYPE to pay for gas. Send HYPE to its address first.",
  AA23: "The account rejected the operation during validation.",
  AA24: "The signature did not verify. The one-time key may already be used on-chain; try again with the next key.",
  AA25: "The nonce is out of date. Refresh and try again.",
  AA31: "The paymaster's deposit is too low to sponsor this. Turn off sponsored gas.",
  AA33: "The paymaster declined: this account is not tier 3, or today's budget is used up.",
  AA95: "Out of gas.",
};
export function explainAA(reason: string): string {
  const code = reason.slice(0, 4);
  return AA[code] ? `${AA[code]} (${reason})` : `The EntryPoint rejected the operation: ${reason}`;
}
