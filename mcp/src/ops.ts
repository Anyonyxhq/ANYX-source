/**
 * Building, simulating, submitting and tracking session-signed UserOperations (ERC-4337 v0.7).
 * Mirrors QuantumWallet.buildOp from the SDK, which needs the owner's master key and so cannot be used here.
 */
import {
  createWalletClient,
  http,
  pad,
  numberToHex,
  decodeEventLog,
  decodeErrorResult,
  BaseError,
  ContractFunctionRevertedError,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { entryPoint07Abi } from "viem/account-abstraction";
import { EXTERNAL } from "../../sdk/src/addresses.js";
import { entryPointAbi } from "../../sdk/src/abi.js";
import { submitToRelayer, type UserOp } from "../../sdk/src/account.js";
import { quantumAccountAbi } from "../../sdk/src/abi.js";
import type { Config } from "./config.js";
import { readSecretFile } from "./config.js";
import { makeChain } from "./chain.js";

const packGas = (hi: bigint, lo: bigint): Hex => pad(numberToHex((hi << 128n) | lo), { size: 32 });
const MASK = (1n << 128n) - 1n;

export const VERIFICATION_GAS = 450_000n;
export const PRE_VERIFICATION_GAS = 150_000n;

/** Executes `callData` as the EntryPoint would (eth_call from the EntryPoint): catches reverts before signing. */
export async function simulateExecution(client: PublicClient, account: Address, callData: Hex) {
  try {
    const gas = await client.estimateGas({ account: EXTERNAL.entryPoint, to: account, data: callData });
    return { ok: true as const, gas };
  } catch (e) {
    return { ok: false as const, error: reason(e) };
  }
}

/** An unsigned op for an already-deployed account (sessions require a deployed account). */
export async function buildSessionOp(client: PublicClient, account: Address, callData: Hex, callGasHint?: bigint) {
  const [nonce, gasPrice] = await Promise.all([
    client.readContract({ address: EXTERNAL.entryPoint, abi: entryPointAbi, functionName: "getNonce", args: [account, 0n] }) as Promise<bigint>,
    client.getGasPrice(),
  ]);
  const callGas = callGasHint ? (callGasHint * 13n) / 10n + 50_000n : 1_500_000n;
  // Priority fee 0 and maxFee = 2 × network price: the account never overpays a bundler.
  const maxFee = gasPrice * 2n;
  const op: UserOp = {
    sender: account,
    nonce,
    initCode: "0x",
    callData,
    accountGasLimits: packGas(VERIFICATION_GAS, callGas),
    preVerificationGas: PRE_VERIFICATION_GAS,
    gasFees: packGas(0n, maxFee),
    paymasterAndData: "0x",
    signature: "0x",
  };
  return op;
}

/** Upper bound of the HYPE the account can be charged for gas by this op. */
export function maxGasCost(op: UserOp): bigint {
  const limits = BigInt(op.accountGasLimits);
  return ((limits >> 128n) + (limits & MASK) + op.preVerificationGas) * (BigInt(op.gasFees) & MASK);
}

export function reason(e: unknown): string {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (rev?.data) return `${rev.data.errorName}(${(rev.data.args ?? []).map(String).join(", ")})`;
    const raw = (e.walk((x: any) => typeof x?.data === "string" && x.data.startsWith("0x")) as any)?.data as Hex | undefined;
    if (raw) return decodeRevert(raw);
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

const extraErrors = [
  { type: "error", name: "CallFailed", inputs: [{ name: "index", type: "uint256" }, { name: "reason", type: "bytes" }] },
  { type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] },
] as const;

export function decodeRevert(raw: Hex): string {
  for (const abi of [entryPoint07Abi, quantumAccountAbi, extraErrors] as any[]) {
    try {
      const d = decodeErrorResult({ abi, data: raw });
      const args = (d.args ?? []).map((a: unknown) =>
        typeof a === "string" && a.startsWith("0x") && a.length > 10 ? decodeRevert(a as Hex) : String(a),
      );
      return `${d.errorName}(${args.join(", ")})`;
    } catch {}
  }
  return raw.length > 10 ? `revert ${raw.slice(0, 74)}${raw.length > 74 ? "…" : ""}` : raw === "0x" ? "revert (no data)" : raw;
}

export interface Submitter {
  mode: "relayer" | "direct";
  submit(op: UserOp): Promise<Hex>;
}

/** Validates the signed op against the real EntryPoint (handleOps eth_call) without spending anything. */
export async function simulateHandleOps(client: PublicClient, op: UserOp, from: Address) {
  try {
    await client.simulateContract({
      account: from,
      address: EXTERNAL.entryPoint,
      abi: entryPoint07Abi,
      functionName: "handleOps",
      args: [[op], from],
    });
    return { ok: true as const };
  } catch (e) {
    return { ok: false as const, error: reason(e) };
  }
}

export function makeSubmitter(cfg: Config, client: PublicClient): Submitter & { from: Address } {
  if (cfg.submit === "direct") {
    const key = readSecretFile(cfg.gasKeyFile!, "gas key") as Hex;
    const gas = privateKeyToAccount(key);
    const wallet = createWalletClient({ chain: makeChain(cfg), transport: http(cfg.rpcUrl), account: gas });
    return {
      mode: "direct",
      from: gas.address,
      async submit(op) {
        const sim = await simulateHandleOps(client, op, gas.address);
        if (!sim.ok) throw new Error(`EntryPoint rejected the op: ${sim.error}`);
        return wallet.writeContract({
          address: EXTERNAL.entryPoint,
          abi: entryPoint07Abi,
          functionName: "handleOps",
          args: [[op], gas.address],
        });
      },
    };
  }
  // Any EOA works as the simulated sender; the relayer runs the same simulation with its own key.
  const from = "0x000000000000000000000000000000000000dEaD" as Address;
  return {
    mode: "relayer",
    from,
    async submit(op) {
      const sim = await simulateHandleOps(client, op, from);
      if (!sim.ok) throw new Error(`EntryPoint rejected the op: ${sim.error}`);
      return (await submitToRelayer(cfg.relayerUrl, op)).txHash;
    },
  };
}

export interface OpResult {
  txHash: Hex;
  blockNumber: string;
  userOpHash: Hex;
  success: boolean;
  actualGasCostWei: string;
  actualGasUsed: string;
  revertReason?: string;
}

/** Waits for the bundle transaction and extracts this op's UserOperationEvent (and revert reason, if any). */
export async function waitForOp(client: PublicClient, txHash: Hex, userOpHash: Hex): Promise<OpResult> {
  const rc = await client.waitForTransactionReceipt({ hash: txHash, timeout: 120_000 });
  const out: OpResult = {
    txHash,
    blockNumber: rc.blockNumber.toString(),
    userOpHash,
    success: false,
    actualGasCostWei: "0",
    actualGasUsed: "0",
  };
  let seen = false;
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== EXTERNAL.entryPoint.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: entryPoint07Abi, data: l.data, topics: l.topics });
      const args = ev.args as any;
      if (args.userOpHash?.toLowerCase() !== userOpHash.toLowerCase()) continue;
      if (ev.eventName === "UserOperationEvent") {
        seen = true;
        out.success = args.success;
        out.actualGasCostWei = args.actualGasCost.toString();
        out.actualGasUsed = args.actualGasUsed.toString();
      } else if (ev.eventName === "UserOperationRevertReason") {
        out.revertReason = decodeRevert(args.revertReason);
      }
    } catch {}
  }
  if (!seen) out.revertReason = out.revertReason ?? `no UserOperationEvent in tx (status ${rc.status})`;
  return out;
}
