import { useState, type ReactNode } from "react";
import { explorerAddress, explorerTx } from "../config";
import { BRAND } from "../brand";
import { short } from "../lib/format";

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-text"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* clipboard blocked: nothing to do */
        }
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/** An address in mono, linked to the explorer, with an optional copy button. */
export function Addr({ a, full, copy, link = true }: { a: string; full?: boolean; copy?: boolean; link?: boolean }) {
  const text = full ? a : short(a, 6);
  return (
    <span className="addr">
      {link ? (
        <a className="mono" href={explorerAddress(a)} target="_blank" rel="noreferrer" title={a}>
          {text}
        </a>
      ) : (
        <span className="mono" title={a}>
          {text}
        </span>
      )}
      {copy && <CopyButton value={a} />}
    </span>
  );
}

export function TxLink({ hash }: { hash: string }) {
  return (
    <a className="mono" href={explorerTx(hash)} target="_blank" rel="noreferrer" title={hash}>
      {short(hash, 8)}
    </a>
  );
}

export type NoticeKind = "info" | "warn" | "error" | "ok";

export function Notice({ kind = "info", title, children }: { kind?: NoticeKind; title?: string; children?: ReactNode }) {
  return (
    <div className={`notice notice-${kind}`} role={kind === "error" ? "alert" : undefined}>
      {title && <p className="notice-title">{title}</p>}
      {children && <div className="notice-body">{children}</div>}
    </div>
  );
}

/** The token trades on the launchpad, but its utility (staking, tiers) is not switched on in the contracts yet. */
export function TokenSoon({ children }: { children?: ReactNode }) {
  return (
    <div className="notdeployed">
      <p className="notdeployed-title">
        {BRAND.tickerTag}: staking and tiers switch on soon
      </p>
      <p>{children ?? `${BRAND.tickerTag} already trades on ${BRAND.launchpad.name}. Buying, selling, staking and tiers from this account open when they are switched on. Everything else on this account works today.`}</p>
    </div>
  );
}

/** A feature whose contract is built but not on mainnet yet (its address env var is empty). */
export function ComingSoon({ what, children }: { what: string; children?: ReactNode }) {
  return (
    <div className="notdeployed">
      <p className="notdeployed-title">{what}: coming soon</p>
      <p>{children ?? "The contract is built and tested, and this panel switches on once it is deployed to Elysium mainnet."}</p>
    </div>
  );
}

export function NotDeployed({ what, children }: { what: string; children?: ReactNode }) {
  return (
    <div className="notdeployed">
      <p className="notdeployed-title">{what}: not deployed yet</p>
      <p>
        {children ??
          "The contracts are not on Elysium mainnet yet. This panel fills in automatically once their addresses are configured."}
      </p>
    </div>
  );
}

/** Label/value rows. Values render in mono. */
export function Readout({ rows, className }: { rows: [ReactNode, ReactNode][]; className?: string }) {
  return (
    <dl className={`readout ${className ?? ""}`}>
      {rows.map(([k, v], i) => (
        <div key={i} className="readout-row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Loading({ label = "Reading chain state" }: { label?: string }) {
  return (
    <p className="loading" role="status">
      <span className="loading-bar" aria-hidden="true" />
      {label}
    </p>
  );
}

export function ErrorLine({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div className="error-line" role="alert">
      <span>{error}</span>
      {onRetry && (
        <button type="button" className="btn-text" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

/** A value that is loading, failed, or ready. */
export function Val({ loading, error, children }: { loading?: boolean; error?: string; children: ReactNode }) {
  if (error) return <span className="val-error" title={error}>unavailable</span>;
  if (loading) return <span className="val-loading" aria-label="loading">…</span>;
  return <>{children}</>;
}

export function Progress({ done, total, label }: { done: number; total: number; label: string }) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="progress">
      <div className="progress-head">
        <span>{label}</span>
        <span className="mono">
          {done}/{total}
        </span>
      </div>
      <div className="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label={label}>
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function Section({ id, title, aside, children, className }: { id?: string; title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section id={id} className={`section ${className ?? ""}`} aria-labelledby={id ? `${id}-h` : undefined} data-reveal="">
      <div className="section-side">
        <h2 id={id ? `${id}-h` : undefined}>{title}</h2>
        {aside && <div className="section-aside">{aside}</div>}
      </div>
      <div className="section-main">{children}</div>
    </section>
  );
}

export function Field({ label, hint, children, htmlFor }: { label: string; hint?: ReactNode; children: ReactNode; htmlFor: string }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <p className="field-hint">{hint}</p>}
    </div>
  );
}
