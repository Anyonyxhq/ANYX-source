import { useApp } from "../state";
import { hasInjectedWallet } from "../lib/browserWallet";
import { Addr } from "./ui";
import type { WalletTxState } from "../lib/useWalletTx";
import { TxLink } from "./ui";

/** Connect / show the browser wallet that pays gas. */
export function GasWalletBar({ purpose = "pay gas" }: { purpose?: string }) {
  const { gas } = useApp();
  if (gas.address)
    return (
      <div className="gasbar">
        <span>
          Gas paid by <Addr a={gas.address} /> (browser wallet). It has no control over any account here.
        </span>
        <button type="button" className="btn-text" onClick={gas.disconnect}>
          Disconnect
        </button>
      </div>
    );
  return (
    <div className="gasbar">
      <span>
        {hasInjectedWallet()
          ? `Connect a browser wallet to ${purpose}. It only pays gas.`
          : `No browser wallet detected. Install one (for example Rabby or MetaMask) to ${purpose}.`}
      </span>
      {hasInjectedWallet() && (
        <button type="button" className="btn btn-small" onClick={() => gas.connect().catch(() => {})} disabled={gas.connecting}>
          {gas.connecting ? "Connecting" : "Connect browser wallet"}
        </button>
      )}
      {gas.error && <span className="val-error">{gas.error}</span>}
    </div>
  );
}

export function TxState({ s }: { s: WalletTxState }) {
  if (!s.busy && !s.done && !s.error) return null;
  return (
    <p className={`txstate ${s.error ? "txstate-error" : s.done ? "txstate-ok" : ""}`} role="status">
      {s.busy && !s.hash && `${s.busy}: confirm in your wallet…`}
      {s.busy && s.hash && (
        <>
          {s.busy}: waiting for <TxLink hash={s.hash} />
        </>
      )}
      {s.done && (
        <>
          {s.done} {s.hash && <TxLink hash={s.hash} />}
        </>
      )}
      {s.error}
    </p>
  );
}
