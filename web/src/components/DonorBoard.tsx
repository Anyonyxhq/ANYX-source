import { BRAND } from "../brand";
import { fmtAgo, useData } from "../lib/data";
import { fmtDate, fmtHype } from "../lib/format";
import { Addr, ErrorLine, Loading, Section } from "./ui";

/** Canary donors leaderboard, from the indexer's canary.json (Funded events + direct transfers). */
export function DonorBoard() {
  const d = useData("canary");
  const c = d.data;
  return (
    <Section
      id="donors"
      title="Donors"
      aside={
        <p>
          Everyone who has grown the bounty, through <code>fund()</code> or a plain transfer to the canary address. Updated every
          30 minutes.
        </p>
      }
    >
      {d.loading && c === undefined && <Loading label="Loading donors" />}
      {d.error && c === undefined && <ErrorLine error={d.error} onRetry={d.reload} />}
      {c === null && <p className="muted">The donor list has not been published yet.</p>}
      {c && (
        <>
          <dl className="stats">
            <div>
              <dt>Donors</dt>
              <dd>{c.totals.donors}</dd>
            </div>
            <div>
              <dt>Through fund()</dt>
              <dd>{fmtHype(BigInt(c.totals.fundedWei), 4)}</dd>
            </div>
            <div>
              <dt>Direct transfers</dt>
              <dd>{c.directSource === "explorer" ? fmtHype(BigInt(c.totals.directWei), 4) : <span className="muted">unavailable</span>}</dd>
            </div>
            <div>
              <dt>Bounty now</dt>
              <dd>{fmtHype(BigInt(c.bountyWei), 4)}</dd>
            </div>
          </dl>
          {c.donors.length === 0 ? (
            <p className="muted">No donations yet. Be the first on the list.</p>
          ) : (
            <div className="table-scroll">
              <table className="data">
                <caption className="sr-only">Canary donors, largest first</caption>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      #
                    </th>
                    <th scope="col">Donor</th>
                    <th scope="col" className="num">
                      Total
                    </th>
                    <th scope="col" className="num hide-sm">
                      Gifts
                    </th>
                    <th scope="col" className="hide-sm">
                      Latest
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {c.donors.slice(0, 50).map((x, i) => (
                    <tr key={x.address}>
                      <td className="num mono">{i + 1}</td>
                      <td>
                        <Addr a={x.address} />
                      </td>
                      <td className="num mono">{fmtHype(BigInt(x.totalWei), 4)}</td>
                      <td className="num mono hide-sm">{x.count}</td>
                      <td className="hide-sm">{x.lastAt ? fmtDate(x.lastAt) : "–"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="note">
            Updated {fmtAgo(c.generatedAt)}. Donating sends a transaction, so it reveals the donor's public key: donate from a
            wallet you don't keep savings in, or from a {BRAND.accountName}.
            {c.directSource !== "explorer" && " Direct transfers could not be read from the explorer this time; only fund() gifts are listed."}
          </p>
        </>
      )}
    </Section>
  );
}
