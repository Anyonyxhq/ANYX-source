import { useEffect, useRef, useState, type FormEvent } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { checkExposure, verdict, SCAN_CHAINS, type ChainExposure, type ExposureStatus } from "@sdk/scanner.js";
import { quantumHubAbi } from "@sdk/abi.js";
import { BRAND } from "../brand";
import { DEPLOYMENT } from "../config";
import { publicClient } from "../lib/clients";
import { errMsg, fmtUnits } from "../lib/format";
import { ErrorLine, Loading } from "./ui";

export const NATIVE: Record<string, string> = { elysium: "HYPE", hyperevm: "HYPE", ethereum: "ETH", arbitrum: "ETH", base: "ETH" };

export const STATUS_LABEL: Record<ExposureStatus, string> = {
  exposed: "Public key exposed",
  hidden: "Key not revealed",
  contract: "Contract",
  delegated: "EIP-7702 delegated",
};

export async function isQuantumAccount(a: string): Promise<boolean> {
  if (!DEPLOYMENT.hub) return false;
  try {
    return (await publicClient.readContract({
      address: DEPLOYMENT.hub,
      abi: quantumHubAbi,
      functionName: "isQuantumAccount",
      args: [a as Address],
    })) as boolean;
  } catch {
    return false;
  }
}

export interface CheckResult {
  address: string;
  rows: ChainExposure[];
  qa: boolean;
}

/** Reads `a` from the page's query (/scanner?a=0x…). */
export function addressFromHash(): string {
  return new URLSearchParams(location.search).get("a") ?? "";
}

/**
 * The wallet check: one field, one button, a verdict in plain words. `full` adds the per-chain table (Scanner page);
 * otherwise it links there.
 */
export function AddressCheck({ id, label, full, autoRun }: { id: string; label: string; full?: boolean; autoRun?: string }) {
  const [input, setInput] = useState(autoRun ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [res, setRes] = useState<CheckResult>();
  const ran = useRef(false);

  const run = async (raw: string) => {
    const a = raw.trim();
    if (!isAddress(a)) {
      setErr("That is not a valid 0x address: 0x followed by 40 hex characters.");
      return;
    }
    setErr(undefined);
    setBusy(true);
    try {
      const addr = getAddress(a);
      const [rows, qa] = await Promise.all([checkExposure(addr), isQuantumAccount(addr)]);
      setRes({ address: addr, rows, qa });
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (autoRun && !ran.current) {
      ran.current = true;
      void run(autoRun);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRun]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void run(input);
  };

  return (
    <div className="check">
      <form onSubmit={onSubmit} className="check" noValidate>
        <label htmlFor={id} className="check-label">
          {label}
        </label>
        <div className="check-bar">
          <input
            id={id}
            placeholder="0x… paste any EVM address"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            inputMode="text"
            aria-invalid={!!err}
          />
          <button className="btn btn-primary" type="submit" disabled={busy || !input.trim()}>
            {busy ? "Checking" : "Check"}
          </button>
        </div>
        {!res && !busy && !err && (
          <p className="check-hint">Reads public data from {SCAN_CHAINS.length} chains. Nothing is stored and nothing is signed.</p>
        )}
      </form>
      {err && <ErrorLine error={err} />}
      {busy && <Loading label={`Checking ${SCAN_CHAINS.map((c) => c.name).join(", ")}`} />}
      {res && !busy && <Result res={res} full={full} />}
    </div>
  );
}

function Mark({ kind }: { kind: "exposed" | "hidden" | "safe" | "info" }) {
  const d =
    kind === "exposed"
      ? "M12 7v6M12 16.5v.5"
      : kind === "hidden"
        ? "M12 7v6M12 16.5v.5"
        : kind === "safe"
          ? "M6.5 12.5l3.5 3.5 7.5-8"
          : "M12 11v6M12 7.5v.5";
  return (
    <span className="verdict-mark" aria-hidden="true">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
        <path d={d} />
      </svg>
    </span>
  );
}

function Result({ res, full }: { res: CheckResult; full?: boolean }) {
  const ok = res.rows.filter((r) => !r.error);
  const failed = res.rows.filter((r) => r.error);
  const v = verdict(ok);
  const sent = ok.filter((r) => r.nonce > 0).map((r) => r.name);
  // One key controls the address on every EVM chain: once it shows anywhere, it is exposed everywhere.
  const leakedElsewhere = ok.some((r) => r.status === "exposed" || r.status === "delegated");
  const delegatedOnly = !ok.some((r) => r.status === "exposed") && ok.some((r) => r.status === "delegated");

  if (ok.length === 0)
    return <ErrorLine error="None of the chains answered, so there is no verdict. Check again in a moment." />;

  let cls: string, kind: "exposed" | "hidden" | "safe" | "info", title: string, body: string;
  if (res.qa) {
    cls = "is-safe";
    kind = "safe";
    title = `Safe: this is a ${BRAND.accountName}`;
    body = "It has no elliptic-curve key. Only hash-based one-time signatures can move its funds.";
  } else if (v === "exposed") {
    cls = "is-exposed";
    kind = "exposed";
    title = "Exposed: its public key is on-chain";
    body =
      delegatedOnly
        ? "It delegated its code with EIP-7702, which publishes the key. A large quantum computer could rebuild the private key from it, on every EVM chain."
        : `It has sent transactions${sent.length ? ` on ${sent.join(", ")}` : ""}, and every send publishes the key. A large quantum computer could rebuild the private key from it, on every EVM chain.`;
  } else if (v === "contract") {
    cls = "";
    kind = "info";
    title = "This is a smart contract";
    body = "A contract has no key of its own. Its safety depends on who controls it, usually an elliptic-curve owner key.";
  } else {
    cls = "is-hidden";
    kind = "hidden";
    title = "Not exposed yet";
    body =
      "No chain we read shows a send from it, so its public key is not on these chains. Its first send will reveal it for good. A signed off-chain message (a permit, a sign-in) also reveals the key, and no chain can see those.";
  }

  return (
    <div className="scan-result">
      <div className={`verdict ${cls}`} role="status">
        <Mark kind={kind} />
        <p className="verdict-title">{title}</p>
        <p className="verdict-body">{body}</p>
        <p className="verdict-links">
          {!res.qa && (
            <a className="link-arrow" href="/account">
              Move to a {BRAND.accountName}
            </a>
          )}
          {!res.qa && v !== "contract" && DEPLOYMENT.lifeboat && (
            <a className="link-arrow" href="/lifeboat">
              Keep it, covered by the Lifeboat
            </a>
          )}
          {!full && (
            <a className="link-arrow" href={`/scanner?a=${res.address}`}>
              Chain-by-chain report
            </a>
          )}
        </p>
      </div>
      {full && (
        <div className="table-scroll">
          <table className="data">
            <caption className="sr-only">Exposure of {res.address} per chain</caption>
            <thead>
              <tr>
                <th scope="col">Chain</th>
                <th scope="col" className="num">
                  Sent txs
                </th>
                <th scope="col" className="num">
                  Balance
                </th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {res.rows.map((r) => (
                <tr key={r.chain}>
                  <td>{r.name}</td>
                  <td className="num mono">{r.error ? "–" : r.nonce.toLocaleString("en-US")}</td>
                  <td className="num mono">{r.error ? "–" : `${fmtUnits(r.balance, 18, 4)} ${NATIVE[r.chain] ?? ""}`}</td>
                  <td>
                    {r.error ? (
                      <span className="tag tag-muted" title={r.error}>
                        RPC unreachable
                      </span>
                    ) : r.status === "hidden" && leakedElsewhere ? (
                      <span className="tag tag-exposed" title="The same key controls this address on every EVM chain">
                        Exposed via another chain
                      </span>
                    ) : (
                      <span className={`tag tag-${r.status}`}>{STATUS_LABEL[r.status]}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {failed.length > 0 && (
        <p className="note">
          {failed.map((f) => f.name).join(", ")} did not answer, so the verdict uses the other chains only. Check again to retry.
        </p>
      )}
    </div>
  );
}
