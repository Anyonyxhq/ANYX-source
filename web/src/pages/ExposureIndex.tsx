import { useMemo, useState } from "react";
import { BRAND } from "../brand";
import { DATA_URL } from "../config";
import { ageHours, fmtAgo, useData, type BadgeFile, type BadgeRow, type ExposureFile, type FeeRoute, type HistoryFile, type TokenExposureRow } from "../lib/data";
import { fmtPct, fmtUsd } from "../lib/format";
import { ErrorLine, Loading, Notice, Section } from "../components/ui";
import { LineChart } from "../components/LineChart";

const ROUTE_LABEL: Record<FeeRoute, string> = {
  feeCollector: "Keyless FeeCollector",
  quantumAccount: BRAND.accountName,
  splitter: "Fee splitter",
  holders: "Token holders",
  wallet: "Wallet or other contract",
};

const COMPOSITION = [
  { key: "exposed", label: "Exposed keys", field: "exposedPct" },
  { key: "hidden", label: "Unrevealed keys", field: "hiddenPct" },
  { key: "contract", label: "Other contracts", field: "contractPct" },
  { key: "quantum", label: `${BRAND.accountName}s`, field: "quantumPct" },
  { key: "pool", label: "Liquidity pool", field: "poolPct" },
  { key: "rest", label: "Outside the scanned holders", field: "unscannedPct" },
] as const;

type Comp = Record<(typeof COMPOSITION)[number]["field"], number>;

export default function ExposureIndex() {
  const exposure = useData("exposure");
  const badges = useData("qsecured");
  const history = useData("history");
  const e = exposure.data;

  return (
    <>
      <header className="page-head">
        <h1 className="display-sm">Quantum Exposure Index</h1>
        <p className="lede">
          How much of {BRAND.launchpad.name}'s token value sits in wallets whose public key is already on-chain. Those are
          the keys a large enough quantum computer could break first. Recomputed every 30 minutes from public data;
          no individual wallet is listed.
        </p>
      </header>

      {exposure.loading && e === undefined && <Loading label="Loading the index" />}
      {exposure.error && e === undefined && <ErrorLine error={exposure.error} onRetry={exposure.reload} />}
      {e === null && (
        <Notice kind="info" title="The index has not been published yet">
          <p>
            The indexer publishes its first numbers a few minutes after it starts. Meanwhile you can scan any token by hand
            on the <a href="/scanner">Scanner</a> page.
          </p>
        </Notice>
      )}
      {e && (
        <>
          <Freshness at={e.generatedAt} />
          <Headline e={e} badges={badges.data ?? undefined} />
          <HistorySection h={history.data ?? undefined} />
          <Leaderboard e={e} badges={badges.data ?? undefined} />
        </>
      )}
      {badges.data && <QSecured b={badges.data} />}
      <Method e={e ?? undefined} b={badges.data ?? undefined} />
    </>
  );
}

function Freshness({ at }: { at: string }) {
  const stale = ageHours(at) > 2;
  return (
    <p className={`freshness ${stale ? "is-stale" : ""}`}>
      Updated <time dateTime={at}>{fmtAgo(at)}</time>
      {stale ? ". The indexer has not reported for a while, so these numbers may be out of date." : "."}
    </p>
  );
}

function CompositionBar({ c, label }: { c: Comp; label: string }) {
  return (
    <>
      <div className="stackbar stackbar-gap" role="img" aria-label={`${label}: ${COMPOSITION.map((s) => `${s.label} ${c[s.field].toFixed(1)}%`).join(", ")}`}>
        {COMPOSITION.map((s) =>
          c[s.field] > 0 ? <span key={s.key} className={`seg seg-${s.key}`} style={{ width: `${Math.min(100, c[s.field])}%` }} title={`${s.label}: ${fmtPct(c[s.field])}`} /> : null,
        )}
      </div>
      <ul className="legend">
        {COMPOSITION.map((s) => (
          <li key={s.key}>
            <span className={`swatch seg-${s.key}`} aria-hidden="true" />
            {s.label} <span className="mono">{fmtPct(c[s.field])}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Headline({ e, badges }: { e: ExposureFile; badges?: BadgeFile }) {
  const T = e.totals;
  return (
    <section className="index-head" aria-labelledby="index-hero">
      <div className="hero-figure-num">
        <p id="index-hero" className="hero-num">
          {fmtPct(T.exposedPct)}
        </p>
        <p className="hero-num-caption">
          of the value of the top {T.tokens} {BRAND.launchpad.name} tokens sits behind exposed public keys: about{" "}
          <strong>{fmtUsd(T.exposedUsd)}</strong> of {fmtUsd(T.marketCapUsd)} in market cap.
        </p>
      </div>
      <CompositionBar c={T} label="Where the supply of the indexed tokens sits, weighted by market cap" />
      <dl className="stats index-stats">
        <div>
          <dt>Holder addresses classified</dt>
          <dd>{T.addresses.toLocaleString("en-US")}</dd>
        </div>
        <div>
          <dt>Of those, key exposed</dt>
          <dd>
            {T.addresses ? fmtPct((T.addressesExposed / T.addresses) * 100) : "–"}{" "}
            <span className="muted">({T.addressesExposed.toLocaleString("en-US")})</span>
          </dd>
        </div>
        <div>
          <dt>Held in {BRAND.accountName}s</dt>
          <dd>
            {fmtPct(T.quantumPct, 2)} <span className="muted">({T.addressesQuantum.toLocaleString("en-US")} accounts)</span>
          </dd>
        </div>
        <div>
          <dt>Q-Secured fee routes</dt>
          <dd>{badges ? `${badges.counts.qSecured} of ${badges.checked}` : "–"}</dd>
        </div>
      </dl>
      <p className="note">
        Per token, the median share behind exposed keys is {fmtPct(T.medianExposedPct)} (mean {fmtPct(T.meanExposedPct)}). The
        headline weights each token by market cap.
      </p>
    </section>
  );
}

function HistorySection({ h }: { h?: HistoryFile }) {
  const pts = h?.points ?? [];
  return (
    <Section id="history" title="Over time" aside={<p>One point per indexer run, market-cap weighted. The token set follows 24h volume, so it changes over time.</p>}>
      {pts.length < 2 ? (
        <p className="muted">
          The history builds up with every run (every 30 minutes). {pts.length === 1 ? "One point so far." : "No points yet."}
        </p>
      ) : (
        <LineChart
          label="Share of indexed token value behind exposed and unrevealed keys over time"
          times={pts.map((p) => p.t)}
          series={[
            { key: "exposed", label: "Behind exposed keys", values: pts.map((p) => p.exposedPct) },
            { key: "hidden", label: "Behind unrevealed keys", values: pts.map((p) => p.hiddenPct) },
          ]}
        />
      )}
    </Section>
  );
}

function RouteTag({ b }: { b?: BadgeRow }) {
  if (!b) return <span className="muted">–</span>;
  if (b.qSecured) return <span className="tag tag-quantum">Q-Secured</span>;
  if (b.pqSharePct > 0) return <span className="tag tag-badge">{fmtPct(b.pqSharePct, 0)} PQ</span>;
  return <span className="tag tag-muted">{ROUTE_LABEL[b.route]}</span>;
}

function Leaderboard({ e, badges }: { e: ExposureFile; badges?: BadgeFile }) {
  const [order, setOrder] = useState<"exposed" | "ready">("exposed");
  const byToken = useMemo(() => new Map((badges?.tokens ?? []).map((b) => [b.address.toLowerCase(), b])), [badges]);
  const rows = [...e.tokens].sort((a, b) => (order === "exposed" ? a.exposedRank - b.exposedRank : a.readyRank - b.readyRank));
  return (
    <Section
      id="leaderboard"
      title="Token leaderboard"
      aside={
        <p>
          Share of each token's circulating supply by holder type. {order === "ready" ? e.readyOrder : "Ranked by the share behind exposed keys."}
        </p>
      }
    >
      <div className="segmented" role="group" aria-label="Ranking">
        <button type="button" aria-pressed={order === "exposed"} onClick={() => setOrder("exposed")}>
          Most exposed
        </button>
        <button type="button" aria-pressed={order === "ready"} onClick={() => setOrder("ready")}>
          Most quantum-ready
        </button>
      </div>
      <div className="table-scroll">
        <table className="data">
          <caption className="sr-only">
            {BRAND.launchpad.name} tokens ranked {order === "exposed" ? "by supply share behind exposed keys" : "by quantum readiness"}
          </caption>
          <thead>
            <tr>
              <th scope="col" className="num">
                #
              </th>
              <th scope="col">Token</th>
              <th scope="col" className="num hide-sm">
                Market cap
              </th>
              <th scope="col">Behind exposed keys</th>
              <th scope="col" className="num hide-sm">
                Unrevealed
              </th>
              <th scope="col" className="num">
                In {BRAND.accountName}s
              </th>
              <th scope="col">Creator fees</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t, i) => (
              <Row key={t.address} t={t} rank={i + 1} b={byToken.get(t.address.toLowerCase())} />
            ))}
          </tbody>
        </table>
      </div>
      {e.tokens.some((t) => t.lowCoverage) && (
        <p className="note">* The scanned holders and the pool cover less than half of this token's supply, so its numbers are less certain.</p>
      )}
    </Section>
  );
}

function Row({ t, rank, b }: { t: TokenExposureRow; rank: number; b?: BadgeRow }) {
  return (
    <tr>
      <td className="num mono">{rank}</td>
      <td>
        <strong>{t.symbol}</strong>
        {t.lowCoverage && <span title="Low coverage"> *</span>} <span className="muted hide-sm">{t.name}</span>
      </td>
      <td className="num mono hide-sm">{fmtUsd(t.marketCapUsd)}</td>
      <td>
        <span className="meter-cell">
          <span className="meter" aria-hidden="true">
            <span className="meter-fill" style={{ width: `${Math.min(100, t.exposedPct)}%` }} />
          </span>
          <span className="mono">{fmtPct(t.exposedPct)}</span>
        </span>
      </td>
      <td className="num mono hide-sm">{fmtPct(t.hiddenPct)}</td>
      <td className="num mono">{fmtPct(t.quantumPct, 2)}</td>
      <td>
        <RouteTag b={b} />
      </td>
    </tr>
  );
}

function QSecured({ b }: { b: BadgeFile }) {
  const secured = b.tokens.filter((t) => t.qSecured);
  const partial = b.tokens.filter((t) => !t.qSecured && t.pqSharePct > 0);
  const order: FeeRoute[] = ["wallet", "splitter", "holders", "quantumAccount", "feeCollector"];
  return (
    <Section
      id="qsecured"
      title="Q-Secured badges"
      aside={
        <p>
          A token is Q-Secured when every creator-fee recipient of its pool is post-quantum: our keyless FeeCollector or a{" "}
          {BRAND.accountName}. Read from the {BRAND.launchpad.name} hook itself, for the top {b.checked} tokens by 24h volume.
        </p>
      }
    >
      <dl className="stats">
        {order.slice(0, 4).map((r) => (
          <div key={r}>
            <dt>{r === "quantumAccount" ? `${ROUTE_LABEL[r]} or FeeCollector` : ROUTE_LABEL[r]}</dt>
            <dd>{r === "quantumAccount" ? b.counts.byRoute.quantumAccount + b.counts.byRoute.feeCollector : b.counts.byRoute[r]}</dd>
          </div>
        ))}
      </dl>
      {secured.length === 0 ? (
        <Notice kind="info" title="No Q-Secured token yet">
          <p>
            None of the top {b.checked} {BRAND.launchpad.name} tokens sends its creator fees to a post-quantum recipient yet.
            {partial.length > 0 && ` ${partial.length} split part of the stream to one.`} A creator can name a{" "}
            {BRAND.accountName} as the fee recipient (the hook's <code>updateRecipient</code>), and the badge appears here at the
            next update.
          </p>
        </Notice>
      ) : (
        <div className="table-scroll">
          <table className="data">
            <caption className="sr-only">Q-Secured tokens</caption>
            <thead>
              <tr>
                <th scope="col">Token</th>
                <th scope="col">Fee recipient</th>
                <th scope="col" className="num">
                  Market cap
                </th>
              </tr>
            </thead>
            <tbody>
              {secured.map((t) => (
                <tr key={t.address}>
                  <td>
                    <strong>{t.symbol}</strong> <span className="tag tag-quantum">Q-Secured</span>
                  </td>
                  <td>{t.route === "splitter" ? `Splitter, ${t.slots?.length} post-quantum slots` : ROUTE_LABEL[t.route]}</td>
                  <td className="num mono">{fmtUsd(t.marketCapUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function Method({ e, b }: { e?: ExposureFile; b?: BadgeFile }) {
  return (
    <Section id="method" title="How it is measured">
      <div className="prose">
        <ul>
          <li>
            Tokens: the top {e?.params.tokens ?? 50} {BRAND.launchpad.name} tokens by 24h volume. Holders: the top{" "}
            {e?.params.holdersPerToken ?? 100} of each, from the {BRAND.launchpad.name} API. Shares are of circulating supply.
          </li>
          <li>
            An address counts as <strong>exposed</strong> when it has sent a transaction on Elysium (nonce above zero) or carries an
            EIP-7702 delegation. Either way its secp256k1 public key is on-chain. An address that has only received is{" "}
            <strong>unrevealed</strong>: safe until its first send. Two leaks are not counted: a send on another EVM chain (the
            key is the same everywhere) and a signed off-chain message such as a permit or a sign-in, which reveals the key
            without touching any chain. The real exposed share can only be higher.
          </li>
          <li>
            Contracts are checked against the {BRAND.accountName} hub. Other contracts (vaults, splitters, multisigs) are shown
            apart: their safety depends on whoever controls them.
          </li>
          <li>
            Totals weight each token by its market cap. Holders outside the scanned top {e?.params.holdersPerToken ?? 100} are
            shown as unscanned, never guessed.
          </li>
          <li>
            Q-Secured: the fee recipient comes from the hook's <code>poolConfig(poolId)</code>; a splitter's slots from its{" "}
            <code>recipients()</code> and <code>shares()</code>.
            {b && b.apiMismatches > 0 && ` For ${b.apiMismatches} pool(s) the ${BRAND.launchpad.name} API disagreed with the hook; the hook was used.`}
          </li>
        </ul>
        <p>
          The JSON behind this page is public: <a href={`${DATA_URL}/exposure.json`}>exposure.json</a>, <a href={`${DATA_URL}/history.json`}>history.json</a>,{" "}
          <a href={`${DATA_URL}/qsecured.json`}>qsecured.json</a>.
        </p>
      </div>
    </Section>
  );
}
