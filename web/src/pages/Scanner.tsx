import { useState } from "react";
import { clean } from "../lib/clean";
import { tokenExposure, type TokenExposure } from "@sdk/scanner.js";
import { EXTERNAL } from "@sdk/addresses.js";
import { BRAND } from "../brand";
import { useAsync } from "../lib/hooks";
import { errMsg, fmtPct, fmtUsd } from "../lib/format";
import { Addr, ErrorLine, Loading, Section } from "../components/ui";
import { AddressCheck, addressFromHash, isQuantumAccount, STATUS_LABEL } from "../components/AddressCheck";

interface MontraToken {
  address: string;
  symbol: string;
  name: string;
  marketCapUsd?: number;
  holders?: number;
  volume24hUsd?: number;
}

async function fetchTopTokens(): Promise<MontraToken[]> {
  const r = await fetch(`${EXTERNAL.montra.api}/api/tokens?limit=12&sort=volume`);
  if (!r.ok) throw new Error(`Montra API answered ${r.status}`);
  const j = (await r.json()) as { tokens?: MontraToken[] };
  return clean(j.tokens ?? []);
}

export default function Scanner() {
  const [prefill] = useState(addressFromHash);
  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">Is your wallet exposed?</h1>
        <p className="lede">
          A normal wallet hides its public key until it sends its first transaction. After that the key is public for good,
          and a large enough quantum computer could rebuild the private key from it. Paste any address to check five chains
          at once.
        </p>
      </header>
      <Section id="scan" title="Check an address" aside={
          <>
            <p>Reads nonce, code and balance from public RPCs. Nothing is stored or signed.</p>
            <p>
              One key controls an address on every EVM chain, so a send on any chain exposes it on all of them. Signing an
              off-chain message (a permit, a "sign in with Ethereum" prompt) reveals the key too, and leaves no trace on any
              chain: a "not revealed" result is the best case, not a guarantee.
            </p>
          </>
        }>
        <AddressCheck id="scan-addr" label="Address to check" full autoRun={prefill || undefined} />
      </Section>
      <ExposureIndex />
    </>
  );
}

function ExposureIndex() {
  const tokens = useAsync(fetchTopTokens, []);
  const [sel, setSel] = useState<MontraToken>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [res, setRes] = useState<TokenExposure>();

  const scan = async (t: MontraToken) => {
    setSel(t);
    setBusy(true);
    setErr(undefined);
    setRes(undefined);
    try {
      setRes(await tokenExposure(t.address, { limit: 100, isQuantumAccount }));
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      id="index"
      title={`Scan a ${BRAND.launchpad.name} token`}
      aside={
        <>
        <p>
          For a {BRAND.launchpad.name} token: how much of the top-100 holders' supply sits behind keys that are already
          public. Holder list from the {BRAND.launchpad.name} API, account state from Elysium.
        </p>
        <p>
          This undercounts: a key revealed by a send on another chain, or by a signed off-chain message (a permit, a sign-in),
          leaves no trace on Elysium, so those holders show as "not revealed".
        </p>
        </>
      }
    >
      {tokens.loading && !tokens.data && <Loading label={`Loading top ${BRAND.launchpad.name} tokens`} />}
      {tokens.error && !tokens.data && <ErrorLine error={`Could not load ${BRAND.launchpad.name} tokens: ${tokens.error}`} onRetry={tokens.reload} />}
      {tokens.data && tokens.data.length === 0 && <p className="muted">{BRAND.launchpad.name} returned no tokens.</p>}
      {tokens.data && tokens.data.length > 0 && (
        <div className="table-scroll">
          <table className="data data-select">
            <caption className="sr-only">Top {BRAND.launchpad.name} tokens by 24-hour volume</caption>
            <thead>
              <tr>
                <th scope="col">Token</th>
                <th scope="col" className="num">
                  Market cap
                </th>
                <th scope="col" className="num hide-sm">
                  24h volume
                </th>
                <th scope="col" className="num hide-sm">
                  Holders
                </th>
                <th scope="col">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.data.map((t) => (
                <tr key={t.address} aria-selected={sel?.address === t.address}>
                  <td>
                    <strong>{t.symbol}</strong> <span className="muted">{t.name}</span>
                  </td>
                  <td className="num mono">{fmtUsd(t.marketCapUsd)}</td>
                  <td className="num mono hide-sm">{fmtUsd(t.volume24hUsd)}</td>
                  <td className="num mono hide-sm">{t.holders?.toLocaleString("en-US") ?? "–"}</td>
                  <td className="num">
                    <button type="button" className="btn btn-small" onClick={() => scan(t)} disabled={busy && sel?.address === t.address}>
                      {sel?.address === t.address && res ? "Rescan" : `Scan ${t.symbol}`}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {busy && sel && <Loading label={`Classifying the top holders of ${sel.symbol}`} />}
      {err && <ErrorLine error={err} onRetry={sel ? () => scan(sel) : undefined} />}
      {res && sel && !busy && <ExposureResult t={sel} r={res} />}
    </Section>
  );
}

function ExposureResult({ t, r }: { t: MontraToken; r: TokenExposure }) {
  const plainContracts = Math.max(0, r.contractPct - r.quantumPct);
  const rest = Math.max(0, 100 - r.supplyScannedPct);
  const segs = [
    { key: "exposed", label: "Exposed EOAs", v: r.exposedPct },
    { key: "hidden", label: "Unrevealed EOAs", v: r.hiddenPct },
    { key: "contract", label: "Contracts (pools, vaults)", v: plainContracts },
    { key: "quantum", label: `${BRAND.accountName}s`, v: r.quantumPct },
    { key: "rest", label: "Outside the top 100", v: rest },
  ];
  const exposedShare = r.supplyScannedPct ? (r.exposedPct / r.supplyScannedPct) * 100 : 0;
  return (
    <div className="exposure">
      <h3 className="exposure-head">
        {t.symbol}: <span className="mono">{fmtPct(r.exposedPct)}</span> of supply sits behind exposed public keys
      </h3>
      <p className="muted">
        Top {r.holdersScanned} holders scanned, covering {fmtPct(r.supplyScannedPct)} of supply. Among them,{" "}
        {fmtPct(exposedShare)} is held by wallets that have already revealed their key.
      </p>
      <div className="stackbar" role="img" aria-label={segs.map((s) => `${s.label} ${s.v.toFixed(1)}%`).join(", ")}>
        {segs.map((s) => (s.v > 0 ? <span key={s.key} className={`seg seg-${s.key}`} style={{ width: `${Math.min(100, s.v)}%` }} /> : null))}
      </div>
      <ul className="legend">
        {segs.map((s) => (
          <li key={s.key}>
            <span className={`swatch seg-${s.key}`} aria-hidden="true" />
            {s.label} <span className="mono">{fmtPct(s.v)}</span>
          </li>
        ))}
      </ul>
      <div className="table-scroll">
        <table className="data">
          <caption className="sr-only">Top holders of {t.symbol}</caption>
          <thead>
            <tr>
              <th scope="col" className="num">
                #
              </th>
              <th scope="col">Holder</th>
              <th scope="col" className="num">
                Share
              </th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {r.rows.slice(0, 20).map((h, i) => (
              <tr key={h.address}>
                <td className="num mono">{i + 1}</td>
                <td>
                  <Addr a={h.address} />
                </td>
                <td className="num mono">{fmtPct(h.pct, 2)}</td>
                <td>
                  <span className={`tag tag-${h.quantum ? "quantum" : h.status}`}>{h.quantum ? BRAND.accountName : STATUS_LABEL[h.status]}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {r.rows.length > 20 && <p className="note">Showing the top 20 of {r.rows.length} scanned holders.</p>}
      <div className="cta-row">
        <p>Holding {t.symbol} in an exposed wallet? A {BRAND.accountName} can hold and trade it with no elliptic-curve key.</p>
        <a className="btn btn-primary" href="/account">
          Move to a {BRAND.accountName}
        </a>
      </div>
    </div>
  );
}
