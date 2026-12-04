import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import type { Hex } from "viem";
import { computeUserOpHash, type Funds, type QuantumWallet } from "@sdk/account.js";
import { DEPLOYMENT, RELAYER_URL, chain } from "../../config";
import { quantumHubAbi } from "@sdk/abi.js";
import { publicClient } from "../../lib/clients";
import { useAccount, useApp } from "../../state";
import { errMsg, fmtHype } from "../../lib/format";
import { sendSignedOp, waitForUserOp, type OpOutcome, type SubmitPath } from "../../lib/submit";
import { hasInjectedWallet } from "../../lib/browserWallet";
import { KEYS_PER_TREE } from "../../lib/trees";
import { Addr, TxLink } from "../../components/ui";
import type { AccountData } from "./data";

type Phase = "idle" | "building" | "signing" | "submitting" | "waiting" | "done" | "failed";

export interface OpState {
  phase: Phase;
  label?: string;
  leaf?: number;
  epoch?: number;
  txHash?: Hex;
  outcome?: OpOutcome;
  error?: string;
  sponsored?: boolean;
}

interface OpCtx {
  state: OpState;
  busy: boolean;
  sponsored: boolean;
  setSponsored: (v: boolean) => void;
  run: (label: string, callData: Hex | (() => Promise<Hex>)) => Promise<boolean>;
  data: AccountData;
}

const Ctx = createContext<OpCtx | null>(null);

export function useOps(): OpCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("OpProvider missing");
  return v;
}

/** Reads the leaf index out of a signed op: signature = kind(1) ‖ uint32 leaf ‖ … */
const leafOf = (sig: Hex) => parseInt(sig.slice(4, 12), 16);

/**
 * Serialises signing across every tab of this origin (Web Locks API), so two tabs can never read the same one-time
 * key counter at once. Falls back to running directly where the API is missing.
 */
async function withSignLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return fn();
  return locks.request("qe/qwots-sign", { mode: "exclusive" }, fn) as Promise<T>;
}

/** Thrown before signing when the account cannot pay for an op. No key is used. */
export function fundsError(f: Funds): string {
  const parts = [`up to ${fmtHype(f.shortfall, 6)} for gas`];
  if (f.fee > 0n) parts.push(`${fmtHype(f.fee, 6)} protocol fee`);
  if (f.value > 0n) parts.push(`${fmtHype(f.value, 6)} sent`);
  return (
    `Not enough HYPE: this operation needs ${fmtHype(f.needed, 6)} in the account (${parts.join(" + ")}) and it holds ${fmtHype(f.balance, 6)}. ` +
    `Nothing was signed and no key was used. Unused gas is refunded to the account's gas deposit after the operation.`
  );
}

/**
 * About how much HYPE a plain transfer can send, after the gas prefund and the protocol fee. Mirrors buildOp's limits
 * (a deployed account's transfer is estimated at no more than 300k call gas). The exact check runs before signing.
 */
export function sendableEstimate(data: AccountData, sponsored: boolean): bigint | undefined {
  if (data.gasPrice === undefined) return undefined;
  const prefund = sponsored ? 0n : ((data.deployed ? 450_000n + 300_000n : 900_000n + 1_500_000n) + 150_000n) * data.gasPrice * 2n;
  const shortfall = data.deposit >= prefund ? 0n : prefund - data.deposit;
  const left = data.hype - shortfall - (data.opFee ?? 0n);
  return left > 0n ? left : 0n;
}

/** The protocol fee the account pays on this op, read fresh from the hub (0 when no hub is configured). */
async function opFeeNow(address: `0x${string}`): Promise<bigint> {
  if (!DEPLOYMENT.hub) return 0n;
  return (await publicClient.readContract({ address: DEPLOYMENT.hub, abi: quantumHubAbi, functionName: "opFeeFor", args: [address] })) as bigint;
}

/**
 * Runs operations for the unlocked account, or for `wallet` when given (an heir driving an inherited account with a
 * wallet from QuantumWallet.attach).
 */
export function OpProvider({ data, onDone, children, wallet: override }: { data: AccountData; onDone: () => void; children: ReactNode; wallet?: QuantumWallet }) {
  const ctx = useAccount();
  const wallet = override ?? ctx.wallet;
  const bump = ctx.bump;
  const { gas } = useApp();
  const [state, setState] = useState<OpState>({ phase: "idle" });
  const [sponsored, setSponsored] = useState(false);
  const busy = ["building", "signing", "submitting", "waiting"].includes(state.phase);
  const useSponsor = sponsored && !!data.sponsorEligible;
  // One operation at a time: a second concurrent sign() could race the key counter.
  const inFlight = useRef(false);

  const run = useCallback(
    async (label: string, callData: Hex | (() => Promise<Hex>)) => {
      if (!wallet || inFlight.current) return false;
      inFlight.current = true;
      const base: OpState = { phase: "building", label, epoch: data.epoch, sponsored: useSponsor };
      setState(base);
      try {
        let path: SubmitPath;
        if (RELAYER_URL) path = { kind: "relayer", url: RELAYER_URL };
        else {
          if (!hasInjectedWallet()) throw new Error("No relayer is configured and no browser wallet was found to pay gas.");
          path = { kind: "wallet", client: gas.client ?? (await gas.connect()) };
        }
        const cd = typeof callData === "function" ? await callData() : callData;
        const op = await wallet.buildOp(cd, { sponsored: useSponsor });
        // The EntryPoint pulls the whole max gas prefund before the call runs. Check that the account can pay it,
        // the fee and the value now, because once signed the key is burned even if the call then reverts.
        const funds = await wallet.funds(op, await opFeeNow(wallet.address));
        if (!funds.ok) throw new Error(fundsError(funds));
        setState({ ...base, phase: "signing" });
        // sign() reserves and persists the next one-time key BEFORE signing. From here on that key is spent.
        const signed = await withSignLock(() => wallet.sign(op));
        const leaf = leafOf(signed.signature);
        setState({ ...base, phase: "submitting", leaf });
        bump();
        const txHash = await sendSignedOp(signed, path);
        setState({ ...base, phase: "waiting", leaf, txHash });
        const outcome = await waitForUserOp(txHash, wallet.address, computeUserOpHash(signed, chain.id));
        setState({
          ...base,
          phase: outcome.success ? "done" : "failed",
          leaf,
          txHash,
          outcome,
          error: outcome.success
            ? undefined
            : outcome.found
              ? "The operation was included but its call reverted. The fee and gas were still charged."
              : "The transaction landed but contained no operation for this account.",
        });
        return outcome.success;
      } catch (e) {
        setState((s) => ({ ...s, phase: "failed", error: errMsg(e) }));
        return false;
      } finally {
        inFlight.current = false;
        bump();
        onDone();
      }
    },
    [wallet, data.epoch, useSponsor, gas, bump, onDone],
  );

  return <Ctx.Provider value={{ state, busy, sponsored, setSponsored, run, data }}>{children}</Ctx.Provider>;
}

const PHASES: { p: Phase; label: string }[] = [
  { p: "building", label: "Build" },
  { p: "signing", label: "Sign with one-time key" },
  { p: "submitting", label: "Submit" },
  { p: "waiting", label: "Wait for inclusion" },
];

/** Status of the most recent operation. */
export function OpStatus() {
  const { state } = useOps();
  if (state.phase === "idle") return null;
  const idx = PHASES.findIndex((x) => x.p === state.phase);
  const finished = state.phase === "done" || state.phase === "failed";
  return (
    <div className={`opstatus ${state.phase === "failed" ? "is-failed" : state.phase === "done" ? "is-done" : ""}`} role="status" aria-live="polite">
      <p className="opstatus-title">
        {state.label}
        {state.phase === "done" && ": succeeded"}
        {state.phase === "failed" && ": failed"}
      </p>
      <ol className="opsteps">
        {PHASES.map((x, i) => (
          <li key={x.p} className={finished || i < idx ? "is-past" : i === idx ? "is-now" : ""}>
            {x.label}
          </li>
        ))}
      </ol>
      {state.leaf !== undefined && (
        <p>
          One-time key <span className="mono">#{state.leaf}</span> of {KEYS_PER_TREE} (epoch {state.epoch}) is now burned. It
          will never sign again{state.phase === "failed" ? ", even though this operation did not go through" : ""}.
        </p>
      )}
      {state.txHash && (
        <p>
          Transaction <TxLink hash={state.txHash} />
          {state.outcome?.actualGasCost !== undefined && (
            <>
              . Gas {state.sponsored ? "paid by the paymaster" : "paid by the account"}: <span className="mono">{fmtHype(state.outcome.actualGasCost, 6)}</span>
            </>
          )}
        </p>
      )}
      {state.error && <p className="val-error">{state.error}</p>}
    </div>
  );
}

/** Shows who pays gas and what signing costs, above every action's submit button. */
export function SignNote() {
  const { data, sponsored, setSponsored } = useOps();
  const { gas } = useApp();
  return (
    <div className="signnote">
      <p>
        Signing burns one-time key <span className="mono">#{data.next}</span> of {KEYS_PER_TREE}.{" "}
        {data.opFee !== undefined && data.opFee > 0n && (
          <>
            Protocol fee <span className="mono">{fmtHype(data.opFee)}</span>.{" "}
          </>
        )}
        {!data.deployed && "This first operation also deploys the account. "}
        {RELAYER_URL ? (
          "Gas is submitted by the relayer and repaid from the account."
        ) : gas.address ? (
          <>
            Gas is submitted by your browser wallet <Addr a={gas.address} link={false} /> and repaid from the {sponsored && data.sponsorEligible ? "paymaster" : "account"}.
          </>
        ) : (
          "You will be asked to connect a browser wallet to submit it. That wallet only pays gas and is repaid by the EntryPoint."
        )}
      </p>
      {data.opFee !== undefined && data.opFee > 0n && data.hype < data.opFee && (
        <p className="val-error">
          The balance ({fmtHype(data.hype, 6)}) is below the protocol fee, which every operation pays from the balance. Send at least{" "}
          {fmtHype(data.opFee - data.hype, 6)} to this account first. Gas can still come from its gas deposit.
        </p>
      )}
      {data.sponsorEligible && (
        <label className="toggle">
          <input type="checkbox" checked={sponsored} onChange={(e) => setSponsored(e.target.checked)} />
          Use sponsored gas (tier 3, {fmtHype(data.sponsorLeft)} left today)
        </label>
      )}
    </div>
  );
}

export function SubmitButton({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  const { busy } = useOps();
  return (
    <button type="submit" className="btn btn-primary" disabled={busy || disabled}>
      {busy ? "Operation in progress" : children}
    </button>
  );
}

